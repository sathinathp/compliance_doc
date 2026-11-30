'use strict';
// The worker's checklist page: every document their company asked for, each with its own upload.
// Everything shown comes from the server for this one personal link; text is set with textContent.

const token = location.pathname.split('/').pop();
const endpoint = '/api/checklist/' + encodeURIComponent(token);
const title = document.getElementById('checklist-title');
const info = document.getElementById('checklist-info');
const retry = document.getElementById('reload');
const progress = document.getElementById('checklist-progress');
const list = document.getElementById('checklist');
const foot = document.getElementById('checklist-foot');
const ACCEPT = '.pdf,.docx,.doc,.rtf,.odt,.pages,.jpg,.jpeg,.png,.webp,.gif,.heic,.heif,.tif,.tiff,.bmp,.txt,.html,.htm,.eml,.msg,.zip';
const STATUS = { needed: ['Needed', 'pill-warn'], received: ['Received, being checked', 'pill-blue'], accepted: ['Accepted', 'pill-pass'] };
const messages = new Map(); // upload results, kept across redraws so the worker sees what happened

function el(tag, props = {}, children = []) {
  const node = Object.assign(document.createElement(tag), props);
  for (const child of children) if (child) node.append(child);
  return node;
}

function showUnavailable(message, canRetry) {
  title.textContent = 'Checklist unavailable';
  info.textContent = message;
  retry.hidden = !canRetry;
  progress.hidden = list.hidden = foot.hidden = true;
}

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = reader.onabort = () => reject(new Error('The file could not be read. Choose it again and retry.'));
    reader.readAsDataURL(file);
  });
}

function itemRow(item) {
  const [label, tone] = STATUS[item.status];
  const sub = item.status === 'accepted' ? 'Nothing more to do.' : [item.deadline && 'Please send it ' + item.deadline + '.', item.note].filter(Boolean).join(' ');
  const head = el('div', { className: 'checklist-head' }, [
    el('div', {}, [el('strong', { textContent: item.requirement }), el('p', { className: 'checklist-sub', textContent: sub })]),
    el('span', { className: 'pill ' + tone, textContent: label }),
  ]);
  const li = el('li', { className: 'checklist-item is-' + item.status }, [head]);
  const result = messages.get(item.id);
  if (result) li.append(el('p', { className: result.error ? 'checklist-error' : 'checklist-result', role: result.error ? 'alert' : 'status', textContent: result.text }));
  if (item.status === 'accepted') return li;

  const id = 'file-' + item.id;
  const input = el('input', { type: 'file', id, accept: ACCEPT, required: true });
  const button = el('button', { type: 'submit', className: 'btn-submit-green', textContent: item.status === 'received' ? 'Send a new copy' : 'Upload' });
  const form = el('form', { className: 'checklist-form' }, [
    el('label', { htmlFor: id, className: 'visually-hidden', textContent: 'Choose your ' + item.requirement }), input, button,
  ]);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const file = input.files[0];
    if (!file) return;
    if (file.size === 0 || file.size > 10 * 1024 * 1024) {
      messages.set(item.id, { error: true, text: file.size === 0 ? 'This file is empty. Choose another document.' : 'Choose a file of 10 MB or less.' });
      return draw(lastView);
    }
    button.disabled = input.disabled = true;
    button.textContent = 'Uploading…';
    try {
      const data = await readFile(file);
      const response = await fetch(endpoint + '/' + encodeURIComponent(item.id), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: { name: file.name, mime: file.type, data } }),
      });
      const result = await response.json();
      if (!response.ok) {
        messages.set(item.id, { error: true, text: result.error || 'The upload could not be confirmed. Please retry.' });
        if (response.status === 410) return load();
        return draw(lastView);
      }
      messages.set(item.id, { text: result.status });
      draw(result.checklist);
    } catch (reason) {
      messages.set(item.id, { error: true, text: reason.message?.startsWith('The file could not be read') ? reason.message : 'The upload could not be confirmed. Check your connection and retry.' });
      draw(lastView);
    }
  });
  li.append(form);
  return li;
}

let lastView = null;
function draw(view) {
  lastView = view;
  const open = view.items.filter((i) => i.status !== 'accepted');
  title.textContent = 'Documents for ' + view.company;
  info.textContent = open.length
    ? 'Hi ' + view.first_name + '. Upload each document below, whenever you have it. You can come back to this page until the link expires.'
    : 'Hi ' + view.first_name + '. Everything on your list is done. Thank you.';
  const done = view.items.length - open.length;
  progress.textContent = done + ' of ' + view.items.length + ' done';
  progress.hidden = !view.items.length;
  list.replaceChildren(...view.items.map(itemRow));
  list.hidden = !view.items.length;
  foot.hidden = !open.length;
  retry.hidden = true;
}

async function load() {
  retry.hidden = true;
  try {
    const response = await fetch(endpoint, { cache: 'no-store' });
    const view = await response.json();
    if (!response.ok) return showUnavailable(view.error || 'This checklist could not be opened.', response.status !== 410);
    if (!view.items.length) {
      title.textContent = 'Nothing to send';
      info.textContent = 'There are no documents waiting for you right now.';
      return;
    }
    draw(view);
  } catch {
    showUnavailable('Check your connection and try again.', true);
  }
}

retry.addEventListener('click', load);
load();
