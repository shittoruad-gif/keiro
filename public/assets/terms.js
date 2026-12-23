'use strict';

// 申し込みの種類の選択と、お支払い・解約の要点の表示（新規登録・初回ログインの同意画面で共通）。
// 文面は src/terms.js が元。ここには書かない。
window.KeiroTerms = {
  async mount({ courses, summary, onChange }) {
    const wanted = new URLSearchParams(location.search).get('course');
    const res = await fetch('/auth/terms-summary' + (wanted ? '?course=' + encodeURIComponent(wanted) : ''));
    if (!res.ok) throw new Error('読み込めませんでした');
    const info = await res.json();
    const state = { version: info.version, course: null, doc: null };
    const show = (c) => {
      state.course = c.key; state.doc = c.doc;
      summary.textContent = '';
      for (const s of c.summary) { const li = document.createElement('li'); li.textContent = s; summary.appendChild(li); }
      if (onChange) onChange(state);
    };
    for (const c of info.courses) {
      const label = document.createElement('label');
      const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'course', value: c.key, required: true });
      const body = document.createElement('span');
      body.append(Object.assign(document.createElement('b'), { textContent: c.name }), Object.assign(document.createElement('small'), { textContent: c.price }));
      label.append(input, body);
      input.addEventListener('change', () => show(c));
      courses.appendChild(label);
      if (c.key === wanted) { input.checked = true; show(c); }
    }
    if (!state.course) summary.appendChild(Object.assign(document.createElement('li'), { textContent: 'お申し込みの内容を選ぶと、ここに表示されます' }));
    return state;
  },
};
