import { createGuessMap } from './guessmap.js';
import { createLanding } from './landing.js';

// guessgeo client. No build step. Street View comes from the Maps JavaScript API; the guess map is
// MapLibre with OpenStreetMap tiles (see guessmap.js).
// The server owns the locations and the scores: this file only shows a panorama by id,
// sends a pin, and displays what comes back.

const $ = (sel) => document.querySelector(sel);
const fmt = (n) => Number(n).toLocaleString('en');
const MAX_ROUND_SCORE = 5000;
const STORAGE_KEY = 'guessgeo:game';

const state = {
  game: null, // { id, settings, total, roundsTotal }
  round: null, // the public round being played
  play: 0, // goes up when a game begins or is left: an answer that arrives for an older one is ignored
  results: [],
  clockOffset: 0, // server time minus browser time, so the countdown matches the server
  pin: null, // { lat, lng }
  busy: false,
  timer: null,
};
let panorama;
let guessMap;
let summaryMap;
let resultShownAt = 0;
let startPano = null; // where the round began, for "Back to start"
let noticeKey = '';

let landing = null;

function setView(view) {
  document.body.dataset.view = view;
  // The launch screen's demo plays only while that screen is shown (it fetches map tiles).
  if (view === 'setup' && window.maplibregl) {
    landing ??= createLanding($('#landing-map'), $('#demo-card'));
    landing.start();
  } else landing?.stop();
}

function notice(text, key = 'general') {
  const el = $('#notice');
  el.textContent = text;
  el.hidden = !text;
  noticeKey = text ? key : '';
}
function clearNotice(key) {
  if (noticeKey === key) notice('');
}

function formatKm(km) {
  if (km < 1) return `${Math.round(km * 1000)} m`;
  if (km < 10) return `${km.toFixed(1)} km`;
  return `${fmt(Math.round(km))} km`;
}

function clock(ms) {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

async function api(path, init = {}) {
  let res;
  try {
    res = await fetch(path, { ...init, headers: { 'content-type': 'application/json' } });
  } catch {
    throw new Error('Could not reach the server. Check your connection and try again.');
  }
  const body = await res.json().catch(() => ({}));
  // 410 means time ran out: the body still carries the round's result, so it is not an error here.
  if (!res.ok && res.status !== 410) {
    throw Object.assign(new Error(body.message || 'Something went wrong. Try again.'), { status: res.status });
  }
  return { status: res.status, body };
}

function remember(id) {
  try { id ? localStorage.setItem(STORAGE_KEY, id) : localStorage.removeItem(STORAGE_KEY); } catch { /* storage can be blocked */ }
}
function remembered() {
  try { return localStorage.getItem(STORAGE_KEY); } catch { return null; }
}

function loadGoogle(key) {
  return new Promise((resolve, reject) => {
    window.__mapsReady = resolve;
    window.gm_authFailure = () => {
      notice('Google rejected the Maps key. Check that it allows this address and the Maps JavaScript API.', 'key');
      $('#setup-form button').disabled = true; // a game on a blank panorama would only waste quota
    };
    const s = document.createElement('script');
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&v=quarterly&loading=async&callback=__mapsReady`;
    s.async = true;
    s.onerror = () => reject(new Error('Could not load Google Maps.'));
    document.head.append(s);
  });
}

function initMaps() {
  guessMap = createGuessMap($('#guess-map'), { onPick: placePin, onError: (m) => notice(m, 'map') });

  // Keep the keyboard from moving the player when movement is off.
  $('#pano').addEventListener('keydown', (e) => {
    const mode = document.body.dataset.movement;
    const moves = ['ArrowUp', 'ArrowDown', 'w', 'W', 's', 'S'];
    if (mode === 'nmpz' || (mode === 'nomove' && moves.includes(e.key))) e.stopPropagation();
  }, true);

  $('#back-to-start').addEventListener('click', () => {
    if (!panorama || !startPano) return;
    panorama.setPano(startPano.pano);
    panorama.setPov({ heading: startPano.heading, pitch: 0 });
    panorama.setZoom(1);
  });
}

function placePin(latLng) {
  if (document.body.dataset.view !== 'play' || state.busy) return false;
  state.pin = latLng;
  $('#guess-btn').disabled = false;
  $('#guess-btn').textContent = 'Guess';
}

function renderHud() {
  $('#hud-round').textContent = `Round ${state.round.round_no} of ${state.game.roundsTotal}`;
  $('#hud-score').textContent = `${fmt(state.game.total)} points`;
}

function startTimer(round) {
  stopTimer();
  const el = $('#hud-timer');
  if (!round.ends_at) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  const tick = () => {
    const left = round.ends_at - (Date.now() + state.clockOffset);
    el.textContent = clock(Math.max(0, left));
    if (left <= 0) {
      stopTimer();
      submit(); // sends the pin if there is one, otherwise a skip
    }
  };
  state.timer = setInterval(tick, 250);
  tick();
}
function stopTimer() {
  clearInterval(state.timer);
  state.timer = null;
}

function startRound(round) {
  state.round = round;
  state.pin = null;
  state.busy = false;
  clearNotice('pano');

  const mode = state.game.settings.movement;
  document.body.dataset.movement = mode;
  $('#guess-btn').disabled = true;
  $('#guess-btn').textContent = 'Place your pin';

  renderHud();
  // Show the view first so the panorama is laid out before it loads.
  setView('play');
  guessMap.reset();
  startPano = null;
  $('#back-to-start').hidden = mode !== 'move';
  loadPanorama(round);
  startTimer(round);
}

// The panorama object is created on the first round, once its container is on screen: a Street View
// created inside a hidden container can stay blank. The same object is then reused for every round.
function ensurePanorama(panoId, heading) {
  if (panorama) return;
  panorama = new google.maps.StreetViewPanorama($('#pano'), {
    pano: panoId,
    pov: { heading, pitch: 0 },
    zoom: 1,
    addressControl: false,
    showRoadLabels: false,
    fullscreenControl: false,
    enableCloseButton: false,
    imageDateControl: false,
    motionTracking: false,
    motionTrackingControl: false,
    visible: true,
  });
  panorama.addListener('status_changed', () => {
    const status = panorama.getStatus();
    if (status && status !== 'OK') notice('Street View is not available at this spot.', 'pano');
    else clearNotice('pano');
  });
  // Keep the angle continuous so the needle never spins the long way round at north.
  let shown = 0;
  panorama.addListener('pov_changed', () => {
    const h = -panorama.getPov().heading;
    shown += ((((h - shown) % 360) + 540) % 360) - 180;
    $('#compass-needle').style.transform = `rotate(${shown}deg)`;
  });
}

// Ask Street View for the panorama first, so a failure says why instead of showing a blank page.
function loadPanorama(round) {
  const slow = setTimeout(() => notice('Street View is taking a long time to answer. Check your connection.', 'pano'), 10_000);
  new google.maps.StreetViewService().getPanorama({ pano: round.pano_id }, (data, status) => {
    clearTimeout(slow);
    if (state.round !== round) return;
    if (status !== google.maps.StreetViewStatus.OK) console.warn('[guessgeo] street view lookup', status);
    if (status !== google.maps.StreetViewStatus.OK || !data?.location?.pano) {
      // Gone from Street View (ZERO_RESULTS): ask the server for another place, once, at no cost.
      if (status === google.maps.StreetViewStatus.ZERO_RESULTS) return replaceDeadRound(round);
      notice(`Street View could not load this spot (${status}).`, 'pano');
      return;
    }
    const heading = round.heading;
    startPano = { pano: data.location.pano, heading };
    ensurePanorama(data.location.pano, heading);
    panorama.setOptions(panoOptionsFor(state.game.settings.movement));
    panorama.setPano(data.location.pano);
    panorama.setPov({ heading, pitch: 0 });
    panorama.setZoom(1);
    panorama.setVisible(true);
    google.maps.event.trigger(panorama, 'resize');
  });
}

async function replaceDeadRound(round) {
  const play = state.play;
  stopTimer(); // the dead round's clock must not fire a skip while the server finds a new place
  notice('That spot is gone from Street View. Finding another one…', 'pano');
  try {
    const { body } = await api(`/api/games/${state.game.id}/rounds/${round.round_no}/replace`, {
      method: 'POST',
      body: JSON.stringify({ failed_pano_id: round.pano_id }),
    });
    if (state.round !== round || document.body.dataset.view !== 'play') return; // the player moved on
    state.clockOffset = body.server_now - Date.now();
    if (body.pano_id === round.pano_id) throw new Error('No other spot is available. Skip this round.');
    startRound(body);
  } catch (e) {
    if (play !== state.play) return;
    notice(e.message, 'pano');
    if (e.status === 409) return resync();
    startTimer(round);
  }
}

function panoOptionsFor(mode) {
  return {
    linksControl: mode === 'move',
    clickToGo: mode === 'move',
    panControl: mode !== 'nmpz',
    zoomControl: mode !== 'nmpz',
    scrollwheel: mode !== 'nmpz',
    disableDoubleClickZoom: mode === 'nmpz',
  };
}

async function submit() {
  if (state.busy || document.body.dataset.view !== 'play') return;
  const play = state.play;
  state.busy = true;
  guessMap.stopPicking();
  stopTimer();
  try {
    const { body } = await api(`/api/games/${state.game.id}/rounds/${state.round.round_no}/guess`, {
      method: 'POST',
      body: JSON.stringify({ guess: state.pin }),
    });
    if (play !== state.play) return; // the player quit meanwhile
    state.clockOffset = body.server_now - Date.now();
    state.game.total = body.total_score;
    state.results.push(body);
    if (body.error === 'deadline_passed') notice('Time ran out. That round scores 0.', 'timeout');
    showResult(body);
  } catch (e) {
    if (play !== state.play) return;
    state.busy = false;
    guessMap.startPicking();
    notice(e.message);
    if (e.status === 409) return resync(); // another tab already moved this game on
    // Network or server hiccup: give the clock back (and retry soon if time is already up).
    setTimeout(() => {
      if (play === state.play && document.body.dataset.view === 'play' && !state.busy) startTimer(state.round);
    }, 2000);
  }
}

async function resync() {
  const play = state.play;
  try {
    const { body } = await api(`/api/games/${state.game.id}`);
    if (play !== state.play) return;
    if (body.results.length > state.results.length) {
      // A guess went through but its answer never reached us: show that result before moving on.
      state.results = body.results;
      state.game.total = body.total_score;
      showResult({
        ...body.results.at(-1),
        total_score: body.total_score,
        finished: body.status === 'finished',
        next_round_no: body.current_round?.round_no ?? null,
      });
    } else if (body.status === 'in_progress') beginGame(body, true);
    else {
      state.results = body.results;
      state.game.total = body.total_score;
      showSummary();
    }
  } catch (e) {
    if (play === state.play) notice(e.message);
  }
}

function showResult(res) {
  setView('result');
  resultShownAt = performance.now(); // a key pressed just as the timer fired must not skip the result
  $('#result-round').textContent = `Round ${res.round_no} of ${state.game.roundsTotal}`;
  $('#result-title').textContent = res.distance_km === null ? 'No guess' : `${formatKm(res.distance_km)} away`;
  $('#result-score').textContent = `${fmt(res.score)} points`;
  $('#result-total').textContent = `Total ${fmt(res.total_score)}`;
  const meter = $('#result-meter');
  meter.style.width = '0%';
  requestAnimationFrame(() => { meter.style.width = `${(res.score / MAX_ROUND_SCORE) * 100}%`; });

  renderHud();
  // Frame the guess and the place in the part of the screen the result card leaves free.
  const card = $('#result').getBoundingClientRect();
  guessMap.showAnswer(res.guess, res.true, { top: 72, left: 48, right: 48, bottom: Math.round(window.innerHeight - card.top) + 32 });

  state.finished = res.finished;
  $('#quit').textContent = res.finished ? 'Back to menu' : 'Quit game';
  if (res.finished) $('#quit-dialog').close(); // nothing left to lose: the question no longer applies
  $('#next').textContent = res.finished ? 'See results' : 'Next round';
  $('#next').onclick = () => {
    clearNotice('timeout');
    if (res.finished) showSummary();
    else enterRound(res.next_round_no, true);
  };
  $('#next').focus();
}

// Leave the current game for the launch screen and forget it, so a reload does not bring it back.
function toMenu() {
  state.play += 1;
  stopTimer();
  remember(null);
  state.round = null;
  state.pin = null;
  state.busy = false;
  $('#quit-dialog').close();
  notice('');
  setView('setup');
  $('#setup').scrollTop = 0;
  $('#setup-form .go').focus({ preventScroll: true });
}

function showSummary() {
  stopTimer();
  $('#quit-dialog').close();
  remember(null);
  setView('summary');
  if (!summaryMap) summaryMap = createGuessMap($('#summary-map'), { cooperative: true });
  summaryMap.showAll(state.results);
  $('#again').focus();
  $('#summary-total').textContent = `${fmt(state.game.total)} points`;
  $('#summary-max').textContent = `Out of ${fmt(state.game.roundsTotal * MAX_ROUND_SCORE)}.`;
  $('#summary-rounds').replaceChildren(
    ...state.results.map((r) => {
      const li = document.createElement('li');
      const dist = document.createElement('strong');
      dist.textContent = r.distance_km === null ? 'No guess' : formatKm(r.distance_km);
      const pts = document.createElement('span');
      pts.className = 'pts';
      pts.textContent = ` · ${fmt(r.score)} points`;
      li.append(dist, pts);
      return li;
    }),
  );
}

function beginGame(view, resumed = false) {
  state.play += 1;
  state.finished = false;
  $('#quit').textContent = 'Quit game';
  state.game = {
    id: view.game_id,
    settings: view.settings,
    total: view.total_score,
    roundsTotal: view.rounds_total,
  };
  state.results = resumed ? view.results : [];
  state.clockOffset = view.server_now - Date.now();
  remember(view.game_id);
  const round = view.current_round;
  // A round that has not started has no panorama yet: ask the server to start its clock now.
  if (round.pano_id) startRound(round);
  else enterRound(round.round_no);
}

async function enterRound(roundNo, fromResult = false) {
  $('#quit-dialog').close();
  setView('loading');
  try {
    const { body } = await api(`/api/games/${state.game.id}/rounds/${roundNo}/start`, { method: 'POST', body: '{}' });
    state.clockOffset = body.server_now - Date.now();
    startRound(body);
  } catch (e) {
    notice(e.message);
    if (e.status === 409) return resync();
    // The game is still there: go back to where the player was so they can try again.
    setView(fromResult ? 'result' : 'setup');
  }
}

async function boot() {
  setView('loading');
  try {
    const cfg = (await api('/api/config')).body;
    if (!cfg.maps_key) {
      setView('setup');
      notice('Add GOOGLE_MAPS_API_KEY to .env and reload.', 'key');
      $('#setup-form button').disabled = true;
      return;
    }
    if (!window.maplibregl) throw new Error('Could not load the map. Check your connection and reload.');
    await loadGoogle(cfg.maps_key);
    await google.maps.importLibrary('streetView');
    initMaps();
    const lastId = remembered();
    if (lastId) {
      try {
        const { body } = await api(`/api/games/${lastId}`);
        if (body.status === 'in_progress') return beginGame(body, true);
        if (body.status === 'finished') {
          state.game = { id: body.game_id, settings: body.settings, total: body.total_score, roundsTotal: body.rounds_total };
          state.results = body.results;
          return showSummary();
        }
        remember(null);
      } catch (e) {
        if (e.status === 404) remember(null); // gone for good; any other error may be temporary, so keep it
      }
    }
    setView('setup');
  } catch (e) {
    setView('setup');
    $('#setup-form button').disabled = true; // no map, no game
    notice(e.message);
  }
}

async function newGame(settings, from) {
  notice('');
  setView('loading');
  try {
    const { body } = await api('/api/games', {
      method: 'POST',
      body: JSON.stringify({ settings }),
    });
    beginGame(body);
  } catch (err) {
    setView(from);
    notice(err.message);
  }
}
$('#setup-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  newGame({ movement: form.movement.value, time_limit_s: Number(form.time.value) }, 'setup');
});
$('#guess-btn').addEventListener('click', submit);

// Space or Enter: guess once a pin is down, or go on from a result. Ignored while typing in a field.
document.addEventListener('keydown', (e) => {
  if (e.repeat || e.altKey || e.ctrlKey || e.metaKey || !(e.key === ' ' || e.key === 'Enter')) return;
  if (e.defaultPrevented) return;
  if (e.target.closest?.('select, input, textarea, button, a, summary, details, [role="button"], [role="link"]')) return;
  if ($('#quit-dialog').open) return;
  const view = document.body.dataset.view;
  if (view === 'play' && state.pin && !state.busy) {
    e.preventDefault();
    submit();
  } else if (view === 'result' && performance.now() - resultShownAt > 400) {
    e.preventDefault();
    $('#next').click();
  }
});
$('#again').addEventListener('click', () => newGame(state.game.settings, 'summary')); // same rules, new places
$('#menu').addEventListener('click', toMenu);
$('#quit').addEventListener('click', () => (state.finished ? toMenu() : $('#quit-dialog').showModal()));
$('#quit-yes').addEventListener('click', toMenu);
$('#quit-no').addEventListener('click', () => $('#quit-dialog').close());

boot();
