'use strict';

const EQUIPMENT = [
  { id: 'eq-1', name: '高精度激光干涉仪', model: 'OPT-420', cat: 'optics', available: true, lab: '光学楼 302' },
  { id: 'eq-2', name: '数字示波器 4 通道', model: 'DSO-900', cat: 'electronics', available: true, lab: '电工楼 205' },
  { id: 'eq-3', name: '双卡 GPU 训练工作站', model: 'CMP-A100', cat: 'compute', available: false, lab: '计算中心 410' },
  { id: 'eq-4', name: '光谱分析仪', model: 'OPT-710', cat: 'optics', available: true, lab: '光学楼 305' },
  { id: 'eq-5', name: '可编程直流电源', model: 'ELC-300', cat: 'electronics', available: true, lab: '电工楼 208' },
  { id: 'eq-6', name: 'FPGA 原型开发板集群', model: 'CMP-VU9', cat: 'compute', available: true, lab: '计算中心 412' },
];

function initBookingApp(doc) {
  const state = { query: '', cat: 'all', selectedId: null };
  const listEl = doc.getElementById('equipment-list');
  const countEl = doc.getElementById('slot-count');
  const searchEl = doc.getElementById('search-input');
  const emptyEl = doc.getElementById('empty-state');
  const resetBtn = doc.getElementById('reset-filter');
  const panelEl = doc.getElementById('booking-panel');
  const targetEl = doc.getElementById('booking-target');
  const formEl = doc.getElementById('booking-form');
  const userEl = doc.getElementById('booking-user');
  const slotEl = doc.getElementById('booking-slot');
  const cancelBtn = doc.getElementById('cancel-booking');
  const feedbackEl = doc.getElementById('booking-feedback');
  const catButtons = Array.from(doc.querySelectorAll('[data-cat]'));

  function getFiltered() {
    const q = state.query.trim().toLowerCase();
    return EQUIPMENT.filter((item) => {
      if (state.cat !== 'all' && item.cat !== state.cat) return false;
      if (!q) return true;
      return item.name.toLowerCase().includes(q) || item.model.toLowerCase().includes(q);
    });
  }

  function openPanel(item) {
    state.selectedId = item.id;
    targetEl.textContent = '预约：' + item.name;
    feedbackEl.textContent = '';
    panelEl.hidden = false;
  }

  function render() {
    const items = getFiltered();
    const avail = items.filter((i) => i.available).length;
    countEl.textContent = `可用 ${avail} / ${items.length} 台`;
    listEl.innerHTML = '';
    if (items.length === 0) {
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;
    for (const item of items) {
      const card = doc.createElement('article');
      card.className = 'eq-card';
      card.dataset.id = item.id;
      const title = doc.createElement('h3');
      title.textContent = item.name;
      const meta = doc.createElement('p');
      meta.className = 'eq-meta';
      meta.textContent = `${item.model} / ${item.lab}`;
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'book-btn';
      btn.textContent = item.available ? '预约此器材' : '维护中';
      btn.disabled = !item.available;
      btn.addEventListener('click', () => openPanel(item));
      card.appendChild(title);
      card.appendChild(meta);
      card.appendChild(btn);
      listEl.appendChild(card);
    }
  }

  searchEl.addEventListener('input', () => {
    state.query = searchEl.value || '';
    render();
  });

  for (const btn of catButtons) {
    btn.addEventListener('click', () => {
      state.cat = btn.dataset.cat || 'all';
      for (const b of catButtons) b.classList.toggle('is-active', b === btn);
      render();
    });
  }

  resetBtn.addEventListener('click', () => {
    state.query = '';
    state.cat = 'all';
    searchEl.value = '';
    for (const b of catButtons) b.classList.toggle('is-active', b.dataset.cat === 'all');
    render();
  });

  cancelBtn.addEventListener('click', () => {
    panelEl.hidden = true;
    state.selectedId = null;
  });

  formEl.addEventListener('submit', (ev) => {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    const who = (userEl.value || '').trim();
    const slot = slotEl.value || '09:00-11:00';
    if (!who) {
      feedbackEl.textContent = '请先填写预约人姓名或学号';
      return;
    }
    feedbackEl.textContent = `已预约 ${state.selectedId}（${who} / ${slot}）`;
  });

  render();
  return { state, render, getFiltered };
}

if (typeof document !== 'undefined') {
  initBookingApp(document);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { EQUIPMENT, initBookingApp };
}
