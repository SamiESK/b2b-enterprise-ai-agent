(function () {
  'use strict';
  const api = window.qmAssistant;
  if (!api) return;
  const $ = (id) => document.getElementById(id);

  const PEBBLE = 'M32 8 C50 8 56 14 56 32 C56 50 50 56 32 56 C14 56 8 50 8 32 C8 14 14 8 32 8 Z';
  const EYES = {
    work: '<g class="b-glance"><g class="b-blink"><rect x="20" y="22" width="9" height="17" rx="4.5" fill="#fff"/><rect x="35" y="22" width="9" height="17" rx="4.5" fill="#fff"/></g></g>',
    think: '<rect x="24" y="19" width="8" height="13" rx="4" fill="#fff"/><rect x="38" y="19" width="8" height="13" rx="4" fill="#fff"/><g class="b-orbit"><circle cx="32" cy="2" r="3" fill="#93C5FD"/></g>',
    ask: '<rect x="19" y="20" width="11" height="21" rx="5.5" fill="#fff"/><rect x="34" y="20" width="11" height="21" rx="5.5" fill="#fff"/>',
    happy: '<path d="M19 35 Q24.5 24 30 35" fill="none" stroke="#fff" stroke-width="5.5" stroke-linecap="round"/><path d="M34 35 Q39.5 24 45 35" fill="none" stroke="#fff" stroke-width="5.5" stroke-linecap="round"/>',
    stopped: '<rect x="20" y="29" width="10" height="5" rx="2.5" fill="#fff"/><rect x="34" y="29" width="10" height="5" rx="2.5" fill="#fff"/>',
  };
  function buddy(face, size) {
    const eyes = EYES[face] || EYES.work;
    return `<svg class="buddy" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true" style="overflow:visible"><path d="${PEBBLE}" fill="#3B82F6"/>${eyes}</svg>`;
  }
  function setFace(face) { $('labelBuddy').innerHTML = buddy(face, 18); }

  const hand = $('hand');
  const ring = $('ring');
  function moveHand(x, y) {
    hand.style.left = Math.round(x) + 'px';
    hand.style.top = Math.round(y) + 'px';
  }
  function setLabel(text) {
    $('labelText').textContent = text || '';
    $('label').hidden = !text;
  }
  function ringOn(rect) {
    if (!rect) { ring.classList.remove('on'); return; }
    ring.style.left = (rect.x - 4) + 'px';
    ring.style.top = (rect.y - 4) + 'px';
    ring.style.width = (rect.w + 8) + 'px';
    ring.style.height = (rect.h + 8) + 'px';
    ring.classList.add('on');
  }
  let restAt = { x: window.innerWidth / 2, y: window.innerHeight - 160 };
  let restFrame = 0;

  api.onEvent((ev) => {
    if (!ev || !ev.type) return;
    switch (ev.type) {
      case 'begin': {
        if (ev.rest) restAt = ev.rest;
        document.body.classList.add('qa-live');
        hand.style.transition = 'none';
        hand.classList.remove('away');
        moveHand(ev.from ? ev.from.x : restAt.x, ev.from ? ev.from.y : window.innerHeight - 40);
        void hand.offsetWidth;
        hand.style.transition = '';
        hand.classList.add('on');
        setFace('think');
        setLabel('');
        restFrame = requestAnimationFrame(() => { restFrame = 0; moveHand(restAt.x, restAt.y); });
        break;
      }
      case 'status':
        setFace(ev.face || 'work');
        break;
      case 'point':
        if (restFrame) { cancelAnimationFrame(restFrame); restFrame = 0; }
        hand.classList.remove('away');
        hand.classList.toggle('fast', !!ev.fast);
        ring.classList.toggle('fast', !!ev.fast);
        if (ev.rect) {
          ringOn(ev.rect);
          moveHand(ev.rect.x + Math.min(40, ev.rect.w / 3), ev.rect.y + ev.rect.h / 2);
        } else {
          ringOn(null);
          moveHand(restAt.x, restAt.y);
        }
        if (ev.label) setLabel(ev.label);
        setFace('work');
        break;
      case 'press': {
        hand.classList.remove('away');
        const r = document.createElement('span');
        r.className = 'ripple';
        $('rippleHost').appendChild(r);
        setTimeout(() => r.remove(), 800);
        break;
      }
      case 'yield':
        hand.classList.add('away');
        break;
      case 'finish': {
        ringOn(null);
        setFace(ev.status === 'done' ? 'happy' : ev.status === 'stopped' || ev.status === 'cancelled' ? 'stopped' : 'ask');
        setLabel('');
        document.body.classList.remove('qa-live');
        hand.classList.remove('away');
        if (ev.home) moveHand(ev.home.x, ev.home.y);
        setTimeout(() => hand.classList.remove('on'), 650);
        break;
      }
      default:
        break;
    }
  });
  api.ready();
})();
