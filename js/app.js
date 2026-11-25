(() => {
  'use strict';

  /* ------------------------------------------------------------------
   * Réglages
   * ------------------------------------------------------------------ */
  const API = 'https://api.animethemes.moe';
  // Relais Cloudflare (worker.js) : AnimeThemes interdit à un autre site de lire ses fichiers audio ; le relais les renvoie
  // avec l'autorisation nécessaire. Sert (1) à garder l'audio en mémoire (lecture instantanée), (2) à trouver le premier son.
  // Laissé vide : le site lit l'audio directement, avec un temps d'attente plus long au démarrage.
  const LEAD_PROXY = /[?&]norelay\b/.test(location.search) ? '' : 'https://opening-proxy.lansorrien.workers.dev/';   // ?norelay dans l'adresse : relais coupé (test)
  // Disjoncteurs : si le relais renvoie 3 erreurs de suite, on s'en passe 2 minutes. Un pour le fichier entier, un pour le
  // premier son (l'un ne coupe pas l'autre). La simple lenteur ne compte pas comme une erreur.
  const mkBreaker = () => {
    let fails = 0, until = 0;
    return {
      up: () => !!LEAD_PROXY && Date.now() > until,
      fail: () => { if (++fails >= 3) { fails = 0; until = Date.now() + 2 * 60 * 1000; } },
      ok: () => { fails = 0; }
    };
  };
  const blobRelay = mkBreaker();
  const leadRelay = mkBreaker();
  const viaRelay = (u, full) => LEAD_PROXY + (LEAD_PROXY.indexOf('?') < 0 ? '?' : '&') + 'u=' + encodeURIComponent(u) + (full ? '&full=1' : '');
  const DEFAULT_LENGTH = 5;       // durée par défaut de l'extrait (secondes)
  const MIN_LENGTH = 0.1;
  const MAX_LENGTH = 20;          // durée maximale de l'extrait
  const MAX_ATTEMPTS = 12;        // essais max pour trouver un opening qui charge
  const RECENT_MEMORY = 40;       // nb d'animes récents évités pour ne pas répéter
  const SEARCH_DELAY = 150;       // délai (ms) avant de lancer la recherche en ligne
  const FALLBACK_TOTAL = 1000;    // si le nombre total d'openings est introuvable
  const LEVELS = ['easy', 'medium', 'hard'];
  const HISTORY_MAX = 14;
  const NAMES_MAX = 6000;         // noms d'animes gardés en mémoire pour la recherche instantanée

  // Index des franchises (mis en cache dans le navigateur pour ne pas tout recalculer)
  const INDEX_KEY = 'opening-quiz-index-v4';
  const INDEX_TTL = 14 * 24 * 3600 * 1000;   // 14 jours
  const INDEX_DELAY = 3000;                  // pause (ms) entre deux requêtes d'indexation (discret pour ne pas surcharger AnimeThemes)
  const NAMES_KEY = 'opening-quiz-names-v1';

  // Variantes de "include" : si l'API en refuse une, on passe à la suivante (moins riche).
  const INC = {
    theme: ['anime,animethemeentries.videos.audio,song.artists', 'anime,animethemeentries.videos.audio,song'],
    members: ['animethemes.song,animesynonyms', 'animethemes.song', 'animethemes'],   // saisons d'une franchise
    search: ['animesynonyms', ''],                                                    // suggestions de la recherche
    detail: ['resources,images,animesynonyms', 'resources,images', 'resources', ''],  // lien MAL, couverture, noms anglais
    lib: ['animethemes.song.artists,animesynonyms', 'animethemes.song', 'animethemes'] // bibliothèque
  };
  const incLevel = { theme: 0, members: 0, search: 0, detail: 0, lib: 0 };

  // On ne garde que les openings "officiels" de la série : pas les films, OVA, spéciaux, courts
  // formats ni les versions doublées. (Ce sont eux qui faussaient la numérotation.)
  const BAD_FORMATS = new Set(['movie', 'ova', 'special', 'tv short']);
  const BAD_GROUP = /dub|english|latin|german|french|spanish|korean|chinese|italian|portuguese|russian|arabic|hindi|tagalog/i;
  const EXTRA_NAME = /\b(movie|film|gekijouban|eiga|ova|oad|specials?|recap|picture drama|tensura nikki|coleus no yume)\b/i;

  const SEASON_FR = { winter: 'Hiver', spring: 'Printemps', summer: 'Été', fall: 'Automne' };
  const TIER_LABEL = { easy: 'Facile', medium: 'Moyen', hard: 'Difficile' };

  /* ------------------------------------------------------------------
   * Éléments du DOM
   * ------------------------------------------------------------------ */
  const $ = (id) => document.getElementById(id);
  const playerCard = $('player-card');
  const playBtn = $('play-btn');
  const volumeWrap = document.querySelector('.volume');
  const volBtn = $('vol-btn');
  const volPanel = $('vol-panel');
  const volRange = $('vol-range');
  const volVal = $('vol-val');
  const seek = $('seek');
  const timeCur = $('time-cur');
  const timeMax = $('time-max');
  const lengthInput = $('length-input');
  const lenMinus = $('len-minus');
  const lenPlus = $('len-plus');
  const statusEl = $('status');
  const noticeEl = $('notice');
  const fullBtn = $('full-btn');
  const lettersBtn = $('letters-btn');
  const lettersEl = $('letters');
  const form = $('answer-form');
  const animeInput = $('anime-input');
  const openingInput = $('opening-input');
  const numField = $('num-field');
  const optNumber = $('opt-number');
  const optAutoVideo = $('opt-autovideo');
  const suggestionsEl = $('suggestions');
  const answerMsg = $('answer-msg');
  const waitMsg = $('wait-msg');
  const submitBtn = $('submit-btn');
  const giveUpBtn = $('giveup-btn');
  const nextStageBtn = $('nextstage-btn');   // mode Progressif : passer à l'extrait suivant sans abandonner
  const resultCard = $('result');
  const verdictEl = $('verdict');
  const detailsEl = $('result-details');
  const nextBtn = $('next-btn');
  const resCover = $('res-cover');
  const resMal = $('res-mal');
  const listBtn = $('list-btn');
  const resVideoBtn = $('res-video-btn');
  const resVideo = $('res-video');
  const scoreboardEl = $('scoreboard');
  const helpWrap = $('help');
  const helpBtn = $('help-btn');
  const historyEl = $('history');
  const streakEl = $('streak');
  const levelBtns = { easy: $('lvl-easy'), medium: $('lvl-medium'), hard: $('lvl-hard') };

  // Mode « extraits éclair » (speed.html) : on part toujours du début de l'opening, et chaque erreur débloque un extrait plus long
  const SPEED = document.body.dataset.mode === 'speed';
  const STEPS = [0.2, 0.8, 2, 5, 20];          // durées successives de l'extrait (secondes)
  const STEP_POINTS = [5, 4, 3, 2, 1];          // points gagnés selon l'extrait où on trouve
  const stagesEl = $('stages');
  const scoreEl = $('speed-score');
  let stage = 0;
  let speedScore = 0;
  const fmtStep = (v) => String(v).replace('.', ',') + ' s';

  /* ------------------------------------------------------------------
   * Outils : textes, noms, stockage
   * ------------------------------------------------------------------ */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rand = (n) => Math.floor(Math.random() * n);
  const pick = (arr) => arr[rand(arr.length)];

  const norm = (s) =>
    String(s || '').toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();

  // Clé "de franchise" : le nom sans les marqueurs de saison ("2nd Season", "Part 2", "(2009)"…)
  function baseKey(name) {
    let s = norm(name);
    s = s.replace(/\b(?:\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth|final|new) season\b/g, ' ')
         .replace(/\bseason \d+\b/g, ' ')
         .replace(/\b(?:part|cour) \d+\b/g, ' ')
         .replace(/\b(?:19|20)\d{2}\b/g, ' ')
         .replace(/\btv\b/g, ' ');
    s = s.replace(/\s+/g, ' ').trim();
    s = s.replace(/\s+(?:ii|iii|iv)$/, '').replace(/\s+the$/, '');
    return s.trim();
  }

  // Titre propre à afficher (même idée, mais en gardant la casse et la ponctuation)
  function cleanTitle(s) {
    return String(s || '')
      .replace(/\s*[:\-–—]?\s*\(?(?:the\s+)?(?:\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth|final|new)\s+season\)?/gi, '')
      .replace(/\s*[:\-–—]?\s*season\s*\d+/gi, '')
      .replace(/\s*[:\-–—]?\s*(?:part|cour)\s*\d+/gi, '')
      .replace(/\s*\((?:19|20)\d{2}\)/g, '')
      .replace(/\s*\(tv\)/gi, '')
      .replace(/\s+(?:II|III|IV)$/, '')
      .replace(/\s*[:\-–—]\s*$/, '')
      .trim();
  }

  const fmtDate = (season, year) => {
    const s = SEASON_FR[String(season || '').toLowerCase()] || '';
    return [s, year || ''].filter(Boolean).join(' ');
  };

  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem(key); return v === null ? fallback : v; } catch (e) { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem(key, String(value)); } catch (e) { /* ignoré */ }
    }
  };

  // Les « includes » que l'API a refusés (400) sont retenus d'une visite à l'autre, pour ne plus perdre une requête à chaque démarrage
  const INC_KEY = 'opening-quiz-inc-v1';
  let incUntil = 0;                  // jusqu'à quand ce qu'on a retenu est valable
  const saveIncLevel = (temporary) => {
    const ttl = temporary ? 3 * 3600 * 1000 : 7 * 24 * 3600 * 1000;     // 3 h si c'était une erreur du serveur, 7 jours si un refus
    incUntil = incUntil ? Math.min(incUntil, Date.now() + ttl) : Date.now() + ttl;
    store.set(INC_KEY, JSON.stringify({ until: incUntil, l: incLevel }));
  };
  (() => {
    try {
      const o = JSON.parse(store.get(INC_KEY, '{}'));
      if (!o || !o.l || !(o.until > Date.now())) return;                // périmé : on réessaie
      incUntil = o.until;
      Object.keys(incLevel).forEach((k) => {
        if (Number.isInteger(o.l[k])) incLevel[k] = Math.max(0, Math.min(o.l[k], INC[k].length - 1));
      });
    } catch (e) { /* ignoré */ }
  })();

  /* ------------------------------------------------------------------
   * Données : franchises faciles / moyennes (js/animes.js)
   * ------------------------------------------------------------------ */
  const SONG_TABLE = typeof SONGS !== 'undefined' ? SONGS : {};

  /* ------------------------------------------------------------------
   * Réglages de l'administrateur : js/overrides.js (écrit par la page admin.html).
   * Ils sont PRIORITAIRES sur js/animes.js : difficulté d'un anime, d'un opening précis (par identifiant),
   * animes ajoutés / retirés de la liste, genres, openings ou animes exclus du jeu.
   * ------------------------------------------------------------------ */
  const OV = (window.OVERRIDES && typeof window.OVERRIDES === 'object') ? window.OVERRIDES : {};
  const OV_ANIMES = OV.animes && typeof OV.animes === 'object' ? OV.animes : {};
  const OV_GENRES = OV.genres && typeof OV.genres === 'object' ? OV.genres : {};
  const OV_EXCLUDED = new Set((Array.isArray(OV.excluded) ? OV.excluded : []).map(Number));
  const OV_EXCLUDED_ANIMES = new Set(Array.isArray(OV.excludedAnimes) ? OV.excludedAnimes : []);
  const GENRE_TABLE = window.ANIME_GENRES || {};

  (Array.isArray(OV.added) ? OV.added : []).forEach((a) => {
    if (!a || !a.slug || ANIMES.some((x) => x.slug === a.slug)) return;
    ANIMES.push({
      title: a.title || a.slug,
      slug: a.slug,
      tier: LEVELS.includes(a.tier) ? a.tier : 'hard',
      ...(a.query ? { query: a.query } : {}),
      ...(Array.isArray(a.aliases) && a.aliases.length ? { aliases: a.aliases } : {}),
      ...(a.prefix ? { prefix: true } : {}),
      ...(a.keep ? { keep: true } : {})
    });
  });
  const ovRemoved = new Set(Array.isArray(OV.removed) ? OV.removed : []);
  for (let i = ANIMES.length - 1; i >= 0; i--) if (ovRemoved.has(ANIMES[i].slug)) ANIMES.splice(i, 1);

  ANIMES.forEach((f) => {
    f.id = f.slug;
    f.local = true;
    f.nkeys = [f.title, ...(f.aliases || [])].map(norm);
    f.anchorBase = baseKey(f.query || f.slug.replace(/_/g, ' '));

    // Corrections de l'administrateur
    const ov = OV_ANIMES[f.slug];
    if (ov && LEVELS.includes(ov.tier)) f.tier = ov.tier;
    f.ovIds = {};                                   // difficulté d'un opening précis (par identifiant AnimeThemes)
    if (ov && ov.opsById && typeof ov.opsById === 'object') {
      Object.keys(ov.opsById).forEach((id) => { if (LEVELS.includes(ov.opsById[id])) f.ovIds[id] = ov.opsById[id]; });
    }
    const gBase = GENRE_TABLE[f.slug] ? String(GENRE_TABLE[f.slug]).split(/\s+/).filter(Boolean) : [];
    f.genres = Array.isArray(OV_GENRES[f.slug]) ? OV_GENRES[f.slug] : gBase;

    // Difficulté de musiques précises, repérées par leur titre
    f.songMap = [];
    const sg = SONG_TABLE[f.slug];
    if (sg) {
      ['easy', 'medium', 'hard'].forEach((t) => {
        String(sg[t] || '').split(';').map((x) => norm(x)).filter(Boolean).forEach((k) => f.songMap.push({ k, t }));
      });
    }
  });

  // Pour les franchises "prefix", tout nom qui commence par l'ancre est regroupé avec elle.
  const prefixAnchors = ANIMES.filter((f) => f.prefix).map((f) => f.anchorBase)
    .sort((a, b) => b.length - a.length);
  const canon = (k) => {
    for (const a of prefixAnchors) if (k === a || k.startsWith(a + ' ')) return a;
    return k;
  };
  const keyOf = (name) => canon(baseKey(name));

  ANIMES.forEach((f) => {
    f.anchor = canon(f.anchorBase);
    f.keys = Array.from(new Set([...[f.title, ...(f.aliases || [])].map(keyOf), f.anchor].filter(Boolean)));
  });

  const curatedBySlug = new Map(ANIMES.map((f) => [f.slug, f]));
  const curatedByKey = new Map();
  ANIMES.forEach((f) => f.keys.forEach((k) => { if (!curatedByKey.has(k)) curatedByKey.set(k, f); }));

  function findCurated(entry) {
    return curatedBySlug.get(entry.slug)
      || curatedByKey.get(keyOf(entry.name))
      || (entry.english ? curatedByKey.get(keyOf(entry.english)) : null)
      || null;
  }

  /* ------------------------------------------------------------------
   * Difficulté d'un opening
   * 1. réglage manuel par numéro   (ops: { 13: "easy" })
   * 2. réglage par titre de musique (songs : js/animes.js, tableau SONGS)
   * 3. sinon une règle de notoriété : le 1er opening de chaque saison est le mieux retenu,
   *    les suivants le sont de moins en moins (2 à 5 : un cran de moins, au-delà : deux crans).
   *    Un opening d'avant 1996 perd un cran de plus, sauf pour les animes "keep".
   * ------------------------------------------------------------------ */
  const STEP_DOWN = { easy: 'medium', medium: 'hard', hard: 'hard' };

  function songTier(f, s) {
    if (!s || !f.songMap.length) return null;
    let partial = null;
    for (const { k, t } of f.songMap) {
      if (s === k) return t;
      if (!partial && k.length >= 5 && s.length >= 5 && (s.includes(k) || k.includes(s))) partial = t;
    }
    return partial;
  }

  function opTier(f, op) {
    if (f.ovIds && op.themeId !== undefined && f.ovIds[op.themeId]) return f.ovIds[op.themeId];   // réglage admin
    if (f.ops && f.ops[op.number]) return f.ops[op.number];
    const st = songTier(f, op.s);
    if (st) return st;
    let t = f.tier;
    const steps = op.fe ? 0 : ((op.seq || 1) <= 5 ? 1 : 2);
    for (let i = 0; i < steps; i++) t = STEP_DOWN[t];
    if (!f.keep && op.year && op.year <= 1995) t = STEP_DOWN[t];
    return t;
  }

  // Toutes les difficultés que peuvent prendre les openings d'une franchise
  function tierSet(f) {
    if (f._ts) return f._ts;
    const s = new Set();
    let t = f.tier;
    s.add(t); t = STEP_DOWN[t]; s.add(t); t = STEP_DOWN[t]; s.add(t);
    f.songMap.forEach((x) => s.add(x.t));
    Object.values(f.ops || {}).forEach((x) => s.add(x));
    Object.values(f.ovIds || {}).forEach((x) => s.add(x));
    f._ts = s;
    return s;
  }

  /* ------------------------------------------------------------------
   * État
   * ------------------------------------------------------------------ */
  const audio = new Audio();
  audio.preload = 'auto';
  const preAudio = new Audio();      // sert à précharger l'opening suivant
  preAudio.preload = 'auto';

  const clampLength = (v) => {
    if (!Number.isFinite(v)) return DEFAULT_LENGTH;
    return Math.min(MAX_LENGTH, Math.max(MIN_LENGTH, Math.round(v * 10) / 10));
  };
  const savedLength = () => clampLength(parseFloat(store.get('opening-quiz-length', String(DEFAULT_LENGTH))));
  let snippetSeconds = SPEED ? STEPS[0] : savedLength();

  function loadLevels() {
    const raw = store.get('opening-quiz-levels', LEVELS.join(','));
    const set = new Set(raw.split(',').filter((l) => LEVELS.includes(l)));
    if (set.size === 0) LEVELS.forEach((l) => set.add(l));
    return set;
  }
  const levels = loadLevels();

  // Genres choisis (mode « devine par genre ») : vide = aucun filtre
  const GENRE_IDS = new Set((window.GENRES || []).map((g) => g.id));
  const GENRE_KEY = 'opening-quiz-genres';
  const genreSel = new Set(store.get(GENRE_KEY, '').split(',').filter((g) => GENRE_IDS.has(g)));
  // Années (mode solo) : 0 = pas de limite
  const YEAR_KEY = 'opening-quiz-years';
  const yearSel = { min: 0, max: 0 };
  (() => { const p = store.get(YEAR_KEY, '').split('-').map((x) => parseInt(x, 10)); yearSel.min = p[0] > 0 ? p[0] : 0; yearSel.max = p[1] > 0 ? p[1] : 0; })();
  const soloOpts = () => ({ genres: Array.from(genreSel), yearMin: yearSel.min, yearMax: yearSel.max });

  let totalOPs = 0;
  let totalKnown = false;

  let roundId = 0;
  let round = null;          // voir infoFromTheme()
  let lastVerdict = null;    // { cls, label, hints } du round en cours
  let resultShown = false;
  let snippetStart = 0;
  let ready = false;
  let fullUnlocked = false;
  let usedFull = false;      // l'indice « Opening entier » a été utilisé
  let lettersShown = false;
  let answered = false;
  let selectedAnime = null;
  let dragging = false;
  let rafId = 0;
  let reloadTimer = 0;
  let hintsAllowed = true;
  let guessNumber = store.get('opening-quiz-guessnumber', '1') !== '0';
  let autoVideo = store.get('opening-quiz-autovideo', '1') !== '0';
  let currentOpts = {};      // réglages du round en cours (pour précharger le suivant)

  // Crochets utilisés par le mode multijoueur (js/multi.js)
  const mp = { active: false, revealed: false, onAnswer: null, onNext: null, onPrefetched: null };

  // Volume des vidéos (plus bas que le son du jeu par défaut), retenu d'une vidéo à l'autre
  let videoVol = 0.5;
  try { const sv = parseFloat(localStorage.getItem('opening-quiz-video-volume-v2')); if (sv >= 0 && sv <= 1) videoVol = sv; } catch (e) { /* ignoré */ }
  function bindVideoVolume(v) {
    v.volume = videoVol;
    v.addEventListener('volumechange', () => {
      if (v.muted) return;
      videoVol = v.volume;
      try { localStorage.setItem('opening-quiz-video-volume-v2', String(videoVol)); } catch (e) { /* ignoré */ }
    });
  }
  bindVideoVolume(resVideo);
  // (js/challenge.js réutilise ces mêmes crochets : un défi se joue comme une partie à un seul joueur)

  const recent = [];                 // derniers animes joués
  const PLAYED_KEY = 'opening-quiz-played';
  const PLAYED_MAX = 1500;            // openings mémorisés pour ne pas les rejouer de sitôt
  let playedList = [];
  try { playedList = JSON.parse(localStorage.getItem(PLAYED_KEY) || '[]').filter((x) => typeof x === 'number'); } catch (e) { playedList = []; }
  const playedSet = new Set(playedList);
  function markPlayed(id) {
    id = Number(id);
    if (!id) return;
    if (playedSet.has(id)) playedList.splice(playedList.indexOf(id), 1);
    playedList.push(id);
    playedSet.add(id);
    while (playedList.length > PLAYED_MAX) playedSet.delete(playedList.shift());
    try { localStorage.setItem(PLAYED_KEY, JSON.stringify(playedList)); } catch (e) { /* ignoré */ }
  }
  // Parmi des openings possibles : ceux pas encore joués d'abord ; sinon, le moins récemment joué
  function freshChoice(cands) {
    const fresh = cands.filter((o) => !playedSet.has(Number(o.themeId)));
    if (fresh.length) return pick(fresh);
    const sorted = cands.slice().sort((a, b) => playedList.indexOf(Number(a.themeId)) - playedList.indexOf(Number(b.themeId)));
    return pick(sorted.slice(0, Math.max(1, Math.ceil(sorted.length / 2))));
  }
  const history = [];                // résultats récents (pour la petite frise)
  let streak = 0;

  const coarsePointer = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;

  /* ------------------------------------------------------------------
   * Compatibilité (téléphone / navigateurs)
   * ------------------------------------------------------------------ */
  const canOgg = ['audio/ogg; codecs="vorbis"', 'audio/ogg; codecs="opus"', 'audio/ogg']
    .some((t) => audio.canPlayType(t));
  if (!canOgg) {
    noticeEl.textContent =
      'Ton navigateur ne semble pas lire le format audio .ogg utilisé par les musiques (fréquent sur iPhone). ' +
      'Essaie avec Chrome ou Firefox, ou sur ordinateur.';
    noticeEl.classList.remove('hidden');
  }

  // Sur iPhone, le volume ne se règle pas depuis la page : on masque alors le bouton.
  audio.volume = 0.5;
  if (Math.abs(audio.volume - 0.5) > 0.01) volumeWrap.classList.add('hidden');

  /* ------------------------------------------------------------------
   * Aide : survol sur ordinateur, appui sur téléphone
   * ------------------------------------------------------------------ */
  helpBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    helpWrap.classList.toggle('open');
  });
  document.addEventListener('click', (e) => {
    if (!helpWrap.contains(e.target)) helpWrap.classList.remove('open');
  });

  /* ------------------------------------------------------------------
   * Options : deviner le numéro, vidéo automatique
   * ------------------------------------------------------------------ */
  function applyGuessNumber(on, persist) {
    guessNumber = on;
    optNumber.checked = on;
    numField.classList.toggle('hidden', !on);
    if (persist) store.set('opening-quiz-guessnumber', on ? '1' : '0');
  }
  optNumber.addEventListener('change', () => {
    if (mp.active) { optNumber.checked = guessNumber; return; }   // en multijoueur, c'est l'hôte qui décide
    applyGuessNumber(!!optNumber.checked, true);
  });

  optAutoVideo.checked = autoVideo;
  optAutoVideo.addEventListener('change', () => {
    autoVideo = !!optAutoVideo.checked;
    store.set('opening-quiz-autovideo', autoVideo ? '1' : '0');
  });
  applyGuessNumber(guessNumber, false);

  /* ------------------------------------------------------------------
   * Boutons d'indice
   * state : 'locked' (grisé) | 'ready' (cliquable) | 'done' (débloqué)
   * ------------------------------------------------------------------ */
  function setHintBtn(btn, label, state) {
    btn.textContent = (state === 'locked' ? '🔒 ' : '') + label;
    btn.disabled = state === 'locked';
    btn.classList.toggle('done', state === 'done');
  }

  /* ------------------------------------------------------------------
   * Volume
   * ------------------------------------------------------------------ */
  function setVolume(percent) {
    const v = Math.min(100, Math.max(0, percent));
    audio.volume = v / 100;
    volRange.value = v;
    volRange.style.setProperty('--p', v + '%');
    volVal.textContent = v + '%';
    volBtn.textContent = v === 0 ? '🔇' : v < 50 ? '🔉' : '🔊';
    store.set('opening-quiz-volume', v);
  }

  const savedVolume = parseInt(store.get('opening-quiz-volume', '50'), 10);
  setVolume(Number.isNaN(savedVolume) ? 50 : savedVolume);

  volRange.addEventListener('input', () => setVolume(Number(volRange.value)));
  volBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    volPanel.classList.toggle('hidden');
  });
  document.addEventListener('click', (e) => {
    if (!volPanel.contains(e.target) && e.target !== volBtn) volPanel.classList.add('hidden');
  });

  /* ------------------------------------------------------------------
   * Barre de lecture
   * - Extrait : la barre couvre uniquement la durée de l'extrait
   * - Opening entier : la barre couvre toute la durée
   * ------------------------------------------------------------------ */
  // Un seul format pour toutes les durées : minutes:secondes.dixièmes (0:05.0 ; 0:10.0 ; 1:32.4)
  const fmtClock = (s) => {
    const d = Math.max(0, Math.floor(s * 10 + 1e-6));        // en dixièmes de seconde
    const sec = Math.floor((d % 600) / 10);
    return Math.floor(d / 600) + ':' + String(sec).padStart(2, '0') + '.' + (d % 10);
  };
  const fmtTime = (s) => fmtClock(s);

  // Durée réellement jouable de l'extrait (au cas où l'audio serait plus court)
  function snippetLength() {
    const d = audio.duration;
    if (!Number.isFinite(d)) return snippetSeconds;
    return Math.max(0.1, Math.min(snippetSeconds, d - snippetStart));
  }

  function seekWindow() {
    if (fullUnlocked) {
      const d = Number.isFinite(audio.duration) ? audio.duration : 0;
      return { offset: 0, length: d };
    }
    return { offset: snippetStart, length: snippetLength() };
  }

  function refreshSeek() {
    const { offset, length } = seekWindow();
    seek.max = String(length || snippetSeconds);
    const pos = dragging
      ? Number(seek.value)
      : Math.min(length, Math.max(0, audio.currentTime - offset));
    if (!dragging) seek.value = String(pos);
    seek.style.setProperty('--p', (length ? (pos / length) * 100 : 0) + '%');
    timeCur.textContent = fmtTime(pos, length);
    timeMax.textContent = fmtTime(length, length);
  }

  seek.addEventListener('pointerdown', () => { dragging = true; });
  window.addEventListener('pointerup', () => { dragging = false; refreshSeek(); });
  window.addEventListener('pointercancel', () => { dragging = false; });

  seek.addEventListener('input', () => {
    if (!ready) return;
    const { offset, length } = seekWindow();
    const pos = Math.min(length, Math.max(0, Number(seek.value)));
    audio.currentTime = offset + pos;
    refreshSeek();
  });

  /* ------------------------------------------------------------------
   * Durée de l'extrait (0,1 à 20 secondes)
   * ------------------------------------------------------------------ */
  function setLengthEnabled(enabled) {
    lengthInput.disabled = !enabled;
    lenMinus.disabled = !enabled;
    lenPlus.disabled = !enabled;
  }

  function applyLength(value, persist = true) {
    snippetSeconds = clampLength(value);
    lengthInput.value = String(snippetSeconds);
    if (persist) store.set('opening-quiz-length', snippetSeconds);

    if (round && ready && !fullUnlocked) {
      // On garde le même point de départ, sauf s'il ne laisse plus assez de place
      const d = audio.duration;
      if (Number.isFinite(d)) snippetStart = Math.max(0, Math.min(snippetStart, d - snippetSeconds - 0.5));
      audio.pause();
      audio.currentTime = snippetStart;
      refreshSeek();
      updatePlayBtn();
    } else {
      timeMax.textContent = fmtTime(snippetSeconds, snippetSeconds);
    }
  }

  lengthInput.value = String(snippetSeconds);
  lengthInput.addEventListener('change', () => applyLength(parseFloat(String(lengthInput.value).replace(',', '.'))));
  // Boutons − / + : de 0,1 s à 1 s on avance par pas de 0,1 s (0,2 ; 0,3 ; 0,4…), au-delà par pas de 1 s
  lenMinus.addEventListener('click', () => applyLength(snippetSeconds > 1.001 ? Math.max(1, snippetSeconds - 1) : snippetSeconds - 0.1));
  lenPlus.addEventListener('click', () => applyLength(snippetSeconds < 0.999 ? snippetSeconds + 0.1 : snippetSeconds + 1));

  /* ------------------------------------------------------------------
   * Lecture audio
   * ------------------------------------------------------------------ */
  function updatePlayBtn() {
    playerCard.classList.toggle('playing', ready && !audio.paused);
    if (!ready) {
      playBtn.textContent = 'Chargement…';
      playBtn.disabled = true;
      return;
    }
    playBtn.disabled = false;
    playBtn.textContent = audio.paused ? '▶ Écouter' : '⏸ Pause';
  }

  // L'ordre de pause met un court instant à couper le son (surtout au tout premier lancement) : on le donne un peu avant la fin
  const STOP_LEAD = 0.06;                                    // secondes (réduit pour les très courts extraits)
  const stopAt = () => { const len = snippetLength(); return snippetStart + len - Math.min(STOP_LEAD, len * 0.25); };

  function tick() {
    if (audio.paused) return;
    const end = snippetStart + snippetLength();
    if (!fullUnlocked && audio.currentTime >= stopAt()) {
      audio.pause();
      audio.currentTime = end;
      refreshSeek();
      updatePlayBtn();
      return;
    }
    refreshSeek();
    rafId = requestAnimationFrame(tick);
  }

  // La boucle d'animation (tick) s'arrête quand l'onglet est en arrière-plan : la limite de l'extrait est donc aussi
  // surveillée par les événements du lecteur, une minuterie exacte, et au retour sur l'onglet.
  let limitTimer = 0;
  function enforceLimit() {
    if (audio.paused || fullUnlocked || !ready) return false;
    const end = snippetStart + snippetLength();
    if (audio.currentTime < stopAt()) return false;
    audio.pause();
    audio.currentTime = end;
    refreshSeek();
    updatePlayBtn();
    return true;
  }
  function armLimit() {
    clearTimeout(limitTimer);
    if (audio.paused || fullUnlocked || !ready) return;
    const left = stopAt() - audio.currentTime;
    limitTimer = setTimeout(() => { if (!enforceLimit()) armLimit(); }, Math.max(20, left * 1000));
  }
  audio.addEventListener('timeupdate', enforceLimit);
  audio.addEventListener('playing', armLimit);
  audio.addEventListener('seeked', armLimit);
  audio.addEventListener('pause', () => clearTimeout(limitTimer));
  document.addEventListener('visibilitychange', enforceLimit);

  audio.addEventListener('play', () => {
    resVideo.pause();                 // jamais deux sons en même temps
    document.dispatchEvent(new CustomEvent('oq:gameaudio'));
    updatePlayBtn();
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(tick);
    armLimit();
  });
  audio.addEventListener('pause', () => { updatePlayBtn(); refreshSeek(); });
  audio.addEventListener('ended', () => { updatePlayBtn(); refreshSeek(); });
  audio.addEventListener('seeked', refreshSeek);
  audio.addEventListener('loadedmetadata', refreshSeek);

  playBtn.addEventListener('click', () => {
    if (!ready) return;

    if (!audio.paused) {
      audio.pause();
      return;
    }

    if (!fullUnlocked) {
      // Extrait : on repart du début si on est hors de la fenêtre ou à la fin
      const end = snippetStart + snippetLength();
      if (audio.currentTime < snippetStart || audio.currentTime >= end - 0.05) {
        audio.currentTime = snippetStart;
      }
    }
    audio.play();
  });

  fullBtn.addEventListener('click', () => {
    if (!ready || fullUnlocked || answered) return;
    fullUnlocked = true;
    usedFull = true;
    setLengthEnabled(false);
    setHintBtn(fullBtn, 'Opening entier', 'done');
    setHintBtn(lettersBtn, 'Initiales', 'ready');
    audio.currentTime = 0;
    refreshSeek();
    audio.play();
  });

  /* ------------------------------------------------------------------
   * Indice : initiales
   * ------------------------------------------------------------------ */
  function buildHint(title) {
    lettersEl.textContent = '';
    title.split(/\s+/).forEach((word) => {
      const shown = Array.from(word).map((ch, i) => {
        if (i === 0) return ch;
        return /[\p{L}\p{N}]/u.test(ch) ? '_' : ch;
      });
      const span = document.createElement('span');
      span.textContent = shown.join(' ');
      lettersEl.appendChild(span);
    });
  }

  lettersBtn.addEventListener('click', () => {
    if (!round || !fullUnlocked || lettersShown || answered) return;
    lettersShown = true;
    buildHint(round.anime.title);
    lettersEl.classList.remove('hidden');
    setHintBtn(lettersBtn, 'Initiales', 'done');
  });

  /* ------------------------------------------------------------------
   * API AnimeThemes (avec mémoire des requêtes déjà faites)
   * ------------------------------------------------------------------ */
  let loadingHold = 0;               // > 0 : un chargement est en cours, l'indexation de fond attend
  let lastFail = '';                 // dernière cause d'échec, affichée si rien ne charge
  // Après une erreur du serveur (503, 429…), toutes les requêtes attendent un peu : insister aggraverait la surcharge
  let apiBackoffUntil = 0;
  // Si AnimeThemes enchaîne les erreurs (503…), on arrête de les solliciter pendant 1 minute : insister ne ferait qu'aggraver la
  // situation (et risque de faire bloquer ta connexion), et le site peut afficher clairement ce qui se passe.
  let apiFailStreak = 0, apiPausedUntil = 0;
  // Si AnimeThemes refuse les demandes du navigateur (503…), elles passent par le relais Cloudflare (autre adresse, autre origine)
  let apiViaRelayUntil = 0;
  const apiRelay = mkBreaker();

  async function apiFetch(path, params, signal, tries = 3) {
    const qs = Object.entries(params || {})
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('&');
    const url = `${API}${path}${qs ? '?' + qs : ''}`;
    const relayUrl = LEAD_PROXY ? LEAD_PROXY + (LEAD_PROXY.indexOf('?') < 0 ? '?' : '&') + 'api=' + encodeURIComponent(path + (qs ? '?' + qs : '')) : '';
    let res = null, switched = false;
    if (Date.now() < apiPausedUntil) {
      lastFail = 'AnimeThemes ne répond pas';
      throw new Error('AnimeThemes en pause');
    }
    // L'ancienne API (api.animethemes.moe) est abandonnée par AnimeThemes (erreur 503) : on passe par leur API GraphQL,
    // dont gql.js remet les réponses dans la forme que le reste du site connaît.
    if (window.AT_GQL && window.AT_GQL.supports(path)) {
      try {
        const gres = await window.AT_GQL.request(path, params, signal);
        if (gres) { apiFailStreak = 0; return gres; }
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        lastFail = String((e && e.message) || e).slice(0, 140);
        if (++apiFailStreak >= 6) { apiFailStreak = 0; apiPausedUntil = Date.now() + 60 * 1000; lastFail = 'AnimeThemes ne répond pas'; }
        throw e;
      }
    }
    for (let attempt = 0; attempt < tries; attempt++) {
      const wait = apiBackoffUntil - Date.now();
      if (wait > 0) await sleep(Math.min(wait, 8000));
      if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const t0 = Date.now();
      let retry = false;
      const useRelay = !!relayUrl && Date.now() < apiViaRelayUntil && apiRelay.up();
      // Passe au relais dès que la demande directe échoue (une seule fois par appel), sans attendre
      const trySwitch = () => {
        if (useRelay || switched || !relayUrl || !apiRelay.up()) return false;
        switched = true;
        apiViaRelayUntil = Date.now() + 15 * 60 * 1000;
        return true;
      };
      try {
        res = await fetch(useRelay ? relayUrl : url, { signal });
        if (Date.now() - t0 > 3000) console.warn('[Opening Quiz] Requête lente (' + ((Date.now() - t0) / 1000).toFixed(1) + ' s) :', path, res.status);
        if (res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) {
          lastFail = 'API ' + res.status;
          if (useRelay) apiRelay.fail();
          else if (trySwitch()) { attempt--; continue; }
          retry = true;
        } else {
          if (useRelay) apiRelay.ok();
          apiFailStreak = 0;
          if (!res.ok && res.status !== 400 && res.status !== 422) lastFail = 'API ' + res.status;
          return res;
        }
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        lastFail = 'API injoignable';        // un 503 sans autorisation « CORS » apparaît aussi comme une simple erreur réseau
        if (useRelay) apiRelay.fail();
        else if (trySwitch()) { attempt--; continue; }
        if (attempt === tries - 1) throw e;
        retry = true;
      }
      if (retry) {
        if (++apiFailStreak >= 6) { apiFailStreak = 0; apiPausedUntil = Date.now() + 60 * 1000; lastFail = 'AnimeThemes ne répond pas'; }
        if (attempt === tries - 1) {
          if (res && res.status === 429) throw new Error('Trop de requêtes (429)');
          return res;
        }
        const ra = res && res.headers && res.headers.get ? Number(res.headers.get('Retry-After')) : 0;
        apiBackoffUntil = Date.now() + Math.min(ra > 0 ? ra * 1000 : 1500 * (attempt + 1), 6000);
      }
    }
    return res;
  }

  // Essaie les variantes de "include" de la plus riche à la plus simple.
  async function fetchVariants(kind, path, params, signal) {
    const list = INC[kind];
    for (let i = Math.min(incLevel[kind], list.length - 1); i < list.length; i++) {
      const last = i >= list.length - 1;
      const p = { ...params };
      if (list[i]) p.include = list[i];
      let res = null, failed = false;
      try {
        // Variante enrichie : un seul essai (sinon on perd du temps) ; la plus simple : tous les essais
        res = await apiFetch(path, p, signal, last ? 3 : 1);
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        if (last) throw e;
        failed = true;                      // erreur réseau / 503 sans autorisation « CORS » : on essaie plus simple
      }
      const refused = res && (res.status === 400 || res.status === 422);
      const serverError = failed || (res && res.status >= 500);
      if ((refused || serverError) && !last) {
        incLevel[kind] = i + 1;
        saveIncLevel(serverError);          // un refus (400) est durable ; une erreur 5xx peut être passagère
        continue;
      }
      return res;
    }
    return null;
  }

  const synsOf = (a) => (a && (a.animesynonyms || a.synonyms)) || [];

  function pickEnglish(syns) {
    if (!Array.isArray(syns)) return '';
    const typeOf = (s) => String(s.type).toLowerCase();
    const e = syns.find((s) => s && s.text && /english|^2$/.test(typeOf(s)));
    if (e) return e.text;
    // Pas de synonyme marqué « English » : AnimeThemes demande de mettre le titre anglais en premier synonyme.
    // On prend donc le premier synonyme « Other » écrit en alphabet latin (ni sigle court, ni japonais).
    const latin = (t) => /^[\x20-\x7E\u00C0-\u024F\u2018-\u201F]+$/.test(t);
    const o = syns.find((s) => s && s.text && /other|^0$/.test(typeOf(s)) && latin(s.text) && s.text.length >= 4 && !/^[A-Z0-9 !?:.\-]{2,8}$/.test(s.text));
    return o ? o.text : '';
  }

  function entryInfo(a) {
    return {
      id: a.id,
      name: a.name || '',
      slug: a.slug,
      year: a.year || 0,
      season: a.season || '',
      format: String(a.media_format || '').toLowerCase(),
      english: pickEnglish(synsOf(a)),
      themes: Array.isArray(a.animethemes) ? a.animethemes : []
    };
  }

  /* --- Mémoire des noms d'animes : la recherche devient instantanée pour tout ce qu'on a déjà croisé --- */
  const nameIndex = new Map();            // slug -> { n, e, y }
  let namesTimer = 0;
  try {
    const saved = JSON.parse(store.get(NAMES_KEY, '{}')) || {};
    Object.keys(saved).forEach((slug) => nameIndex.set(slug, saved[slug]));
  } catch (e) { /* mémoire illisible : on repart de zéro */ }

  function saveNames() {
    try {
      const o = {};
      nameIndex.forEach((v, k) => { o[k] = v; });
      store.set(NAMES_KEY, JSON.stringify(o));
    } catch (e) { /* ignoré */ }
  }

  function indexEntries(list) {
    let changed = false;
    list.forEach((e) => {
      if (!e || !e.slug || !e.name) return;
      const old = nameIndex.get(e.slug);
      if (!old || (e.english && !old.e)) {
        nameIndex.set(e.slug, { n: e.name, e: e.english || (old ? old.e : ''), y: e.year || 0 });
        changed = true;
      }
    });
    if (nameIndex.size > NAMES_MAX) {
      const extra = nameIndex.size - NAMES_MAX;
      Array.from(nameIndex.keys()).slice(0, extra).forEach((k) => nameIndex.delete(k));
    }
    if (changed) {
      clearTimeout(namesTimer);
      namesTimer = setTimeout(saveNames, 1500);
    }
  }

  const seasonOrder = (s) => ({ winter: 0, spring: 1, summer: 2, fall: 3 }[String(s).toLowerCase()] ?? 4);
  const songKey = (t) => (t && t.song && t.song.title ? norm(t.song.title) : '');
  // Un opening officiel de la série : type OP, sans version doublée
  const usableTheme = (t) => t && t.type === 'OP' && !(t.group && BAD_GROUP.test(String(t.group)));

  // Numérote les openings "à la suite" à travers les saisons d'une franchise.
  // Seuls les épisodes de la série comptent : films, OVA, spéciaux, courts formats et entrées de
  // format inconnu avec un autre titre sont ignorés (sauf l'anime de départ lui-même).
  function computeOps(members, anchorSlug) {
    const anchor = members.find((m) => m.slug === anchorSlug);
    const anchorKey = anchor ? baseKey(anchor.name) : null;
    const allowed = (m) => {
      if (m.slug === anchorSlug) return true;
      if (BAD_FORMATS.has(m.format) || EXTRA_NAME.test(m.name)) return false;
      if (m.format === 'tv' || m.format === 'ona') return true;
      // format inconnu : on ne garde que les saisons portant le même titre que l'anime de départ
      return anchorKey !== null && baseKey(m.name) === anchorKey;
    };

    const list = members
      .filter(allowed)
      .slice()
      .sort((a, b) => (a.year - b.year) || (seasonOrder(a.season) - seasonOrder(b.season)));

    let offset = 0;
    const ops = [];
    list.forEach((m) => {
      const opThemes = m.themes.filter(usableTheme);
      if (!opThemes.length) return;
      const seqs = opThemes.map((t) => t.sequence || 1);
      const minSeq = Math.min(...seqs);
      const maxSeq = Math.max(...seqs);
      const continuous = minSeq > 1;      // la saison continue déjà la numérotation : on la garde telle quelle
      opThemes.forEach((t) => {
        const seq = t.sequence || 1;
        ops.push({ themeId: t.id, number: continuous ? seq : offset + seq, year: m.year, s: songKey(t), seq, fe: seq === minSeq });
      });
      offset = continuous ? Math.max(offset, maxSeq) : offset + maxSeq;
    });
    return ops;
  }

  // Numéros qui portent exactement la même musique (ex. opening 2 et 3 identiques)
  function altNumbers(ops, op) {
    if (!op.s) return [];
    return Array.from(new Set(ops.filter((o) => o.s === op.s && o.number !== op.number).map((o) => o.number)))
      .sort((a, b) => a - b);
  }

  // Recherche d'animes par nom (avec leurs openings), pour retrouver toutes les saisons.
  // Les réponses sont gardées en mémoire : une même franchise n'est demandée qu'une fois.
  const membersCache = new Map();
  // La recherche par nom (?q=) dépend d'un service d'AnimeThemes qui tombe parfois en panne (503). Dans ce cas on ne
  // la redemande pas pendant 45 s, et on se rabat sur la fiche de l'anime par son identifiant (une seule saison).
  let searchDownUntil = 0;
  function getMembersList(q) {
    const key = String(q).toLowerCase();
    if (membersCache.has(key)) return membersCache.get(key);
    if (Date.now() < searchDownUntil) return Promise.resolve([]);
    const p = (async () => {
      try {
        let res = await fetchVariants('members', '/anime', { q, 'filter[has]': 'animethemes', 'page[size]': 30 });
        if (res && (res.status === 400 || res.status === 422)) {
          res = await fetchVariants('members', '/anime', { q, 'page[size]': 30 });
        }
        if (!res || !res.ok) {
          if (!res || res.status >= 500 || res.status === 429) searchDownUntil = Date.now() + 45000;
          return [];
        }
        const data = await res.json();
        const list = (data.anime || []).map(entryInfo);
        indexEntries(list);
        return list;
      } catch (err) {
        if (!(err && err.name === 'AbortError')) { searchDownUntil = Date.now() + 45000; console.warn('[Opening Quiz] Recherche par nom indisponible :', err && err.message); }
        return [];
      }
    })();
    membersCache.set(key, p);
    p.then((list) => { if (!list.length) membersCache.delete(key); }, () => membersCache.delete(key));
    if (membersCache.size > 300) membersCache.delete(membersCache.keys().next().value);
    return p;
  }

  // Franchise "tout-venant" (difficile) : regroupe les saisons d'un anime tiré au hasard.
  const looseCache = new Map();
  async function franchiseFor(entry, theme) {
    const key = keyOf(entry.name);
    const cacheKey = key + '|' + (BAD_FORMATS.has(entry.format) ? entry.slug : '');
    if (looseCache.has(cacheKey)) return looseCache.get(cacheKey);

    let members = [];
    if (!BAD_FORMATS.has(entry.format)) {
      try {
        const list = await getMembersList(cleanTitle(entry.name));
        members = list.filter((e) => keyOf(e.name) === key);
      } catch (err) {
        console.warn('[Opening Quiz] Saisons introuvables :', err);
      }
    }
    const mine = members.find((m) => m.slug === entry.slug);
    if (!mine || !mine.themes.some((t) => t.id === theme.id)) {
      members = members.filter((m) => m.slug !== entry.slug);
      members.push({ ...entry, themes: [{ id: theme.id, type: 'OP', sequence: theme.sequence, group: theme.group, song: theme.song }] });
    }
    const fr = { ops: computeOps(members, entry.slug) };
    looseCache.set(cacheKey, fr);
    return fr;
  }

  /* --- Franchises de la liste (facile / moyen) --- */

  function resolveCurated(f) {
    // Un résultat partiel (une seule saison, recherche en panne) est refait au bout de 5 minutes, quand la recherche remarche
    if (f._data && f._partialAt && Date.now() - f._partialAt > 5 * 60 * 1000 && Date.now() > searchDownUntil) {
      f._data = undefined; f._p = null; f._partialAt = 0;
    }
    if (f._data !== undefined) return Promise.resolve(f._data);
    if (!f._p) {
      f._p = doResolveCurated(f).then(
        (d) => { f._data = d; f._partialAt = d && d.partial ? Date.now() : 0; if (!d) f._dead = true; return d; },
        (err) => { f._p = null; throw err; }
      );
    }
    return f._p;
  }

  async function doResolveCurated(f) {
    const q = f.query || f.slug.replace(/_/g, ' ');
    const list = (await getMembersList(q)).slice();
    const partial = !list.length && Date.now() < searchDownUntil;     // recherche en panne : on n'aura qu'une saison

    let anchor = list.find((e) => e.slug === f.slug)
      || list.find((e) => f.keys.includes(keyOf(e.name)) && !BAD_FORMATS.has(e.format))
      || list.find((e) => f.keys.includes(keyOf(e.name)))
      || null;

    if (!anchor) {                                   // dernier recours : le slug exact
      const res = await fetchVariants('members', `/anime/${encodeURIComponent(f.slug)}`, {});
      if (res && res.ok) {
        const data = await res.json();
        if (data.anime) { anchor = entryInfo(data.anime); list.push(anchor); }
      }
    }
    if (!anchor) return null;

    const key = keyOf(anchor.name);
    const members = list.filter((e) => keyOf(e.name) === key);
    if (!members.some((m) => m.slug === anchor.slug)) members.push(anchor);

    const ops = computeOps(members, anchor.slug);
    if (!ops.length) return null;
    return { name: anchor.name, ops, partial };
  }

  /* --- Détails d'un opening / d'un anime --- */

  async function fetchTheme(themeId) {
    const res = await fetchVariants('theme', `/animetheme/${themeId}`, {});
    if (!res || !res.ok) throw new Error('HTTP ' + (res && res.status));
    const data = await res.json();
    return data.animetheme || null;
  }

  // Lien MyAnimeList, couverture et nom anglais (requête séparée : l'API ne les donne pas via l'opening)
  const detailCache = new Map();
  async function fetchAnimeDetails(slug) {
    if (!slug) return null;
    if (detailCache.has(slug)) return detailCache.get(slug);
    let out = null;
    try {
      const res = await fetchVariants('detail', `/anime/${encodeURIComponent(slug)}`, {});
      if (res && res.ok) {
        const a = (await res.json()).anime || {};
        const r = Array.isArray(a.resources) ? a.resources.find((x) => /myanimelist/i.test(String(x.site))) : null;
        const malId = r && r.external_id ? String(r.external_id) : '';
        out = {
          malId,
          malUrl: r ? (r.link || (malId ? `https://myanimelist.net/anime/${malId}` : '')) : '',
          cover: pickCover(a.images),
          english: pickEnglish(synsOf(a))
        };
      }
    } catch (err) {
      console.warn('[Opening Quiz] Détails de l\'anime indisponibles :', err);
    }
    if (out) detailCache.set(slug, out);
    return out;
  }

  // Extrait audio, vidéo et infos musicales d'un "theme" (null si pas d'audio, NSFW ou doublé).
  function candidateFromTheme(theme) {
    if (!usableTheme(theme)) return null;

    let url = null;
    let video = null;
    // On préfère les versions non NSFW, puis sans crédits ; si tout est NSFW, on prend quand même (son + vidéo)
    const entries = (theme.animethemeentries || []).slice().sort((a, b) => (a.nsfw ? 1 : 0) - (b.nsfw ? 1 : 0));
    entries.forEach((entry) => {
      (entry.videos || []).forEach((v) => {
        if (!url && v.audio && v.audio.link) url = v.audio.link;
        if (v.link && (!video || (v.nc && !video.nc && !!video.nsfwEntry === !!entry.nsfw))) { video = v; video.nsfwEntry = !!entry.nsfw; }
      });
    });
    if (!url) return null;

    const song = theme.song || null;
    const artists = [];
    if (song && Array.isArray(song.artists)) {
      song.artists.forEach((a) => { if (a && a.name) artists.push(a.name); });
    }
    if (!artists.length && song && Array.isArray(song.performances)) {
      song.performances.forEach((p) => { if (p && p.artist && p.artist.name) artists.push(p.artist.name); });
    }

    return {
      url,
      videoUrl: video ? video.link : '',
      songTitle: song && song.title ? song.title : '',
      artists
    };
  }

  function pickCover(images) {
    if (!Array.isArray(images) || !images.length) return '';
    const large = images.find((i) => /large/i.test(String(i.facet)));
    return (large || images[0]).link || '';
  }

  // Assemble tout ce qu'il faut pour un round.
  function infoFromTheme(theme, number, f, extra = {}) {
    const cand = candidateFromTheme(theme);
    if (!cand) return null;
    const a = theme.anime || {};
    const english = pickEnglish(synsOf(a));
    const title = f ? f.title : cleanTitle(english || a.name || '');
    const keys = new Set([...(f ? f.keys : []), keyOf(a.name), english ? keyOf(english) : null].filter(Boolean));

    return {
      ...cand,
      themeId: theme.id,
      number,
      altNumbers: extra.altNumbers || [],
      tier: extra.tier || 'hard',
      recentKey: f ? f.slug : keyOf(a.name),
      animeSlug: a.slug || '',
      year: a.year || 0,
      season: a.season || '',
      cover: pickCover(a.images),
      mal: '',
      malId: '',
      fixedTitle: !!f,
      anime: { title, keys, name: a.name || '' }
    };
  }

  // Complète un round avec le lien MAL, la couverture et le nom anglais.
  async function prepareInfo(info) {
    const det = await fetchAnimeDetails(info.animeSlug);
    if (!det) return;
    if (det.cover) info.cover = det.cover;
    info.mal = det.malUrl || '';
    info.malId = det.malId || '';
    if (det.english) {
      info.anime.keys.add(keyOf(det.english));
      if (!info.fixedTitle) info.anime.title = cleanTitle(det.english);
    }
  }

  // Les infos du round qu'on peut ranger dans une liste
  function entryFromRound() {
    if (!round) return null;
    return {
      id: round.themeId,
      title: round.anime.title,
      number: round.number,
      songTitle: round.songTitle,
      artists: round.artists,
      year: round.year,
      season: round.season,
      slug: round.animeSlug,
      tier: round.tier,
      mal: round.mal,
      cover: round.cover,
      audio: round.url,
      video: round.videoUrl
    };
  }

  /* ------------------------------------------------------------------
   * Difficultés
   * ------------------------------------------------------------------ */
  function updateLevelUI() {
    LEVELS.forEach((l) => {
      levelBtns[l].classList.toggle('active', levels.has(l));
      levelBtns[l].setAttribute('aria-pressed', String(levels.has(l)));
    });
  }

  function scheduleReload() {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(loadRound, 500);   // laisse le temps de cliquer plusieurs difficultés
  }

  LEVELS.forEach((l) => {
    levelBtns[l].addEventListener('click', () => {
      if (mp.active) return;                    // en multijoueur, c'est l'hôte qui règle les difficultés
      if (levels.has(l)) {
        if (levels.size === 1) return;          // il faut toujours au moins une difficulté
        levels.delete(l);
      } else {
        levels.add(l);
      }
      store.set('opening-quiz-levels', LEVELS.filter((x) => levels.has(x)).join(','));
      updateLevelUI();
      scheduleReload();
    });
  });

  const yearOk = (y, o) => !y || ((!o.yearMin || y >= o.yearMin) && (!o.yearMax || y <= o.yearMax));

  // Facile / moyen : on choisit une franchise de la liste, puis un de ses openings de cette difficulté.
  async function randomOpeningCurated(level, opts) {
    const has = (f) => !f._dead && !OV_EXCLUDED_ANIMES.has(f.slug) && tierSet(f).has(level)
      && (!f._data || f._data.ops.some((o) => opTier(f, o) === level && yearOk(o.year, opts)));

    let pool = ANIMES.filter((f) => has(f) && !recent.includes(f.slug));
    if (!pool.length) pool = ANIMES.filter((f) => has(f) && !recent.slice(-3).includes(f.slug));
    if (!pool.length) pool = ANIMES.filter(has);
    if (!pool.length) return null;

    // On préfère un anime qui a encore des openings jamais joués
    let f = null;
    let data = null;
    let candidates = [];
    for (let t = 0; t < 6 && pool.length; t++) {
      const cand = pool.splice(rand(pool.length), 1)[0];
      const d = await resolveCurated(cand);
      if (!d) { if (!f) { f = cand; } continue; }
      const c = d.ops.filter((o) => opTier(cand, o) === level && yearOk(o.year, opts));
      if (!c.length) continue;
      if (!f || !data) { f = cand; data = d; candidates = c; }
      if (c.some((o) => !playedSet.has(Number(o.themeId)))) { f = cand; data = d; candidates = c; break; }
    }
    if (!data) {
      console.warn('[Opening Quiz] Anime introuvable :', f && f.title, `(slug "${f && f.slug}")`);
      return null;
    }
    const op = freshChoice(candidates);

    const theme = await fetchTheme(op.themeId);
    return infoFromTheme(theme, op.number, f, { altNumbers: altNumbers(data.ops, op), tier: level });
  }

  // Mode « genres » : on pioche parmi les animes de la liste qui ont au moins l'un des genres choisis
  // (toutes leurs openings, dans les difficultés cochées).
  async function randomOpeningGenre(opts) {
    const wanted = new Set(opts.genres);
    const lv = opts.levels ? LEVELS.filter((l) => opts.levels.includes(l)) : LEVELS.filter((l) => levels.has(l));
    const okOp = (f, o) => lv.includes(opTier(f, o)) && yearOk(o.year, opts);
    const base = (f) => !f._dead && !OV_EXCLUDED_ANIMES.has(f.slug)
      && f.genres.some((g) => wanted.has(g))
      && Array.from(tierSet(f)).some((t) => lv.includes(t))
      && (!f._data || f._data.ops.some((o) => okOp(f, o)));

    let pool = ANIMES.filter((f) => base(f) && !recent.includes(f.slug));
    if (!pool.length) pool = ANIMES.filter((f) => base(f) && !recent.slice(-3).includes(f.slug));
    if (!pool.length) pool = ANIMES.filter(base);
    if (!pool.length) return null;

    let f = null;
    let data = null;
    let candidates = [];
    for (let t = 0; t < 6 && pool.length; t++) {
      const cand = pool.splice(rand(pool.length), 1)[0];
      const d = await resolveCurated(cand);
      if (!d) continue;
      const c = d.ops.filter((o) => okOp(cand, o));
      if (!c.length) continue;
      if (!data) { f = cand; data = d; candidates = c; }
      if (c.some((o) => !playedSet.has(Number(o.themeId)))) { f = cand; data = d; candidates = c; break; }
    }
    if (!data) return null;
    const op = freshChoice(candidates);
    const theme = await fetchTheme(op.themeId);
    return infoFromTheme(theme, op.number, f, { altNumbers: altNumbers(data.ops, op), tier: opTier(f, op) });
  }

  // Nombre total d'openings : avec une page de 1 résultat, la dernière page = le total.
  async function probeTotal() {
    try {
      const res = await apiFetch('/animetheme', { 'filter[type]': 'OP', 'page[size]': 1 });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const last = data.links && data.links.last;
      const m = last && /page(?:\[number\]|%5Bnumber%5D)=(\d+)/i.exec(last);
      if (m) { totalKnown = true; return Number(m[1]); }
      if (data.meta && data.meta.last_page) { totalKnown = true; return Number(data.meta.last_page); }
      if (data.meta && data.meta.total) { totalKnown = true; return Number(data.meta.total); }
    } catch (err) {
      console.warn('[Opening Quiz] Total des openings introuvable :', err);
    }
    totalKnown = false;
    return FALLBACK_TOTAL;
  }

  // Difficile : un opening au hasard dans tout le catalogue, hors openings déjà classés facile / moyen.
  async function randomOpeningHard(opts) {
    if (!totalOPs) {
      totalOPs = await probeTotal();
      renderCounts();
    }
    const n = 1 + rand(totalOPs);
    const res = await fetchVariants('theme', '/animetheme', {
      'filter[type]': 'OP',
      'page[size]': 1,
      'page[number]': n
    });
    if (!res || !res.ok) throw new Error('Réponse API invalide');

    const data = await res.json();
    const theme = (data.animethemes || [])[0];
    if (!theme || !theme.anime || !usableTheme(theme)) return null;
    if (!yearOk(theme.anime.year, opts)) return null;
    if (playedSet.has(Number(theme.id))) return null;

    const entry = entryInfo(theme.anime);
    indexEntries([entry]);
    const f = findCurated(entry);
    let number;
    let alts = [];

    if (f) {
      // Anime de la liste : on ne garde que ses openings classés "difficile"
      if (recent.includes(f.slug)) return null;
      const fdata = await resolveCurated(f);
      const op = fdata && fdata.ops.find((o) => o.themeId === theme.id);
      if (!op || opTier(f, op) !== 'hard') return null;
      number = op.number;
      alts = altNumbers(fdata.ops, op);
    } else {
      if (recent.includes(keyOf(entry.name))) return null;
      const fr = await franchiseFor(entry, theme);
      const op = fr.ops.find((o) => o.themeId === theme.id);
      number = op ? op.number : (theme.sequence || 1);
      alts = op ? altNumbers(fr.ops, op) : [];
    }
    return infoFromTheme(theme, number, f, { altNumbers: alts, tier: 'hard' });
  }

  // Tire une difficulté parmi celles activées, puis un opening de cette difficulté.
  async function fetchRandomOpening(opts = {}) {
    const active = opts.levels ? LEVELS.filter((l) => opts.levels.includes(l)) : LEVELS.filter((l) => levels.has(l));
    // Tirage pondéré : le catalogue « difficile » est de loin le plus grand, il doit revenir plus souvent
    const bag = [];
    (active.length ? active : LEVELS).forEach((l) => { for (let k = 0; k < (l === 'hard' ? 3 : 1); k++) bag.push(l); });
    const level = pick(bag);
    let info;
    if (opts.genres && opts.genres.length) info = await randomOpeningGenre(opts);
    else if (level === 'hard') {
      // beaucoup de tirages « difficile » sont écartés (déjà joués, anime de la liste…) : on réessaie ici
      // plutôt que de retomber sur facile / moyen, ce qui ferait tourner en boucle les mêmes openings
      for (let k = 0; k < 8 && !info; k++) info = await randomOpeningHard(opts);
    } else info = await randomOpeningCurated(level, opts);
    // Openings / animes exclus par l'administrateur : on en tire un autre
    if (info && (OV_EXCLUDED.has(Number(info.themeId)) || OV_EXCLUDED_ANIMES.has(info.animeSlug))) return null;
    return info;
  }

  /* ------------------------------------------------------------------
   * Nombre d'openings par difficulté (calculé en arrière-plan puis mis en cache)
   * ------------------------------------------------------------------ */
  function setCount(name, text) {
    document.querySelectorAll(`[data-count="${name}"]`).forEach((el) => { el.textContent = text; });
  }

  function renderCounts() {
    let easy = 0;
    let medium = 0;
    let done = 0;
    ANIMES.forEach((f) => {
      if (f._data) {
        done++;
        f._data.ops.forEach((o) => {
          const t = opTier(f, o);
          if (t === 'easy') easy++;
          else if (t === 'medium') medium++;
        });
      } else if (f._dead) {
        done++;
      }
    });
    const finished = done >= ANIMES.length;
    const suffix = finished ? '' : ' (calcul en cours…)';
    setCount('easy', easy + suffix);
    setCount('medium', medium + suffix);
    setCount('hard', totalKnown
      ? '≈ ' + Math.max(0, totalOPs - easy - medium).toLocaleString('fr-FR') + suffix
      : 'des milliers');
  }

  let indexStamp = Date.now();

  function loadIndexCache() {
    try {
      const raw = localStorage.getItem(INDEX_KEY);
      if (!raw) return;
      const c = JSON.parse(raw);
      if (!c || Date.now() - c.t > INDEX_TTL) return;
      indexStamp = c.t;
      ANIMES.forEach((f) => {
        const d = c.d && c.d[f.slug];
        if (d === null) {
          f._dead = true;
        } else if (d) {
          f._data = {
            name: d.n,
            ops: d.o.map(([themeId, number, year, s, seq, fe]) => ({ themeId, number, year, s, seq, fe: !!fe }))
          };
        }
      });
      if (c.total) { totalOPs = c.total; totalKnown = !!c.known; }
    } catch (err) { /* cache illisible : on repart de zéro */ }
  }

  function saveIndexCache() {
    try {
      const d = {};
      ANIMES.forEach((f) => {
        if (f._data && !f._partialAt) d[f.slug] = { n: f._data.name, o: f._data.ops.map((o) => [o.themeId, o.number, o.year, o.s, o.seq, o.fe ? 1 : 0]) };
        else if (f._dead) d[f.slug] = null;
      });
      localStorage.setItem(INDEX_KEY, JSON.stringify({ t: indexStamp, d, total: totalOPs, known: totalKnown }));
    } catch (err) { /* ignoré */ }
  }

  async function runIndex() {
    if (!totalOPs) {
      totalOPs = await probeTotal();
    }
    renderCounts();

    const todo = ANIMES.filter((f) => f._data === undefined && !f._dead);
    for (let i = todo.length - 1; i > 0; i--) {           // ordre aléatoire
      const j = rand(i + 1);
      [todo[i], todo[j]] = [todo[j], todo[i]];
    }

    let sinceSave = 0, fails = 0;
    for (const f of todo) {
      if (f._data !== undefined || f._dead) continue;
      while (loadingHold > 0) await sleep(500);
      try {
        await resolveCurated(f);
        fails = 0;
      } catch (err) {
        console.warn('[Opening Quiz] Indexation :', err);
        // L'API est en difficulté : on ralentit, puis on abandonne pour 10 minutes plutôt que d'insister
        if (++fails >= 4) { store.set('opening-quiz-index-cooldown', String(Date.now() + 10 * 60 * 1000)); break; }
        await sleep(Math.min(5000 * Math.pow(2, fails - 1), 60000));
        continue;
      }
      renderCounts();
      if (++sinceSave >= 8) { saveIndexCache(); sinceSave = 0; }
      await sleep(INDEX_DELAY);
    }
    saveIndexCache();
    renderCounts();
  }

  window.addEventListener('beforeunload', () => { saveIndexCache(); saveNames(); });
  window.addEventListener('pagehide', () => { try { audio.pause(); } catch (e) { /* ignoré */ } });
  window.addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });   // page ressortie de la mémoire du navigateur : état périmé, on recharge

  /* ------------------------------------------------------------------
   * Chargement audio
   * ------------------------------------------------------------------ */
  // Le fichier audio est téléchargé en entier en mémoire dès qu'on connaît l'opening : au moment de le jouer,
  // il n'y a plus rien à attendre. Si le serveur refuse ce téléchargement, on lit en direct comme avant.
  const audioBlobs = new Map();           // adresse -> { promise, blobUrl }
  function fetchAudioBlob(url) {
    const known = audioBlobs.get(url);
    if (known) return known.promise;
    const rec = { blobUrl: '', blob: null, promise: null };
    rec.promise = (async () => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 25000);
      const viaProxy = blobRelay.up();
      try {
        const res = await fetch(viaProxy ? viaRelay(url, true) : url, { signal: ctl.signal });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const blob = await res.blob();
        // L'ancien relais ne renvoie que le début du fichier (≈ 20 s) : on ne s'en sert jamais comme opening complet
        if (viaProxy && blob.size <= 330000) throw new Error('fichier partiel');
        rec.blob = blob;
        rec.blobUrl = URL.createObjectURL(blob);
        if (viaProxy) blobRelay.ok();
        return rec.blobUrl;
      } catch (e) {
        if (viaProxy) blobRelay.fail();
        return '';
      } finally { clearTimeout(timer); }
    })();
    audioBlobs.set(url, rec);
    while (audioBlobs.size > 6) {
      const oldest = audioBlobs.keys().next().value;
      const r = audioBlobs.get(oldest);
      audioBlobs.delete(oldest);
      if (r && r.blobUrl && audio.src !== r.blobUrl) { try { URL.revokeObjectURL(r.blobUrl); } catch (e) { /* ignoré */ } }
    }
    return rec.promise;
  }

  /* ------------------------------------------------------------------
   * Mode Progressif : départ de l'extrait au premier son
   * ------------------------------------------------------------------
   * Les serveurs d'AnimeThemes interdisent à un autre site de lire leurs fichiers audio : on passe donc par un petit
   * relais (Cloudflare Worker, voir worker.js) qui renvoie le début du fichier avec l'autorisation nécessaire.
   * Colle ici l'adresse de ton relais, par exemple 'https://opening-proxy.ton-compte.workers.dev/'.
   * Laissée vide, cette fonction est désactivée et le mode Progressif part du début de l'opening comme avant. */
  const DEBUG_LEAD = /[?&]debug\b/.test(location.search);   // speed.html?debug : affiche le départ trouvé dans la correction
  const leadText = new Map();
  const SOUND_REL = 0.12;          // le son « commence » quand il atteint 12 % du volume habituel de l'opening (≈ -18 dB)
  const SOUND_MIN = 0.004;         // volume minimal absolu (0 à 1), au cas où l'opening est très doux
  const SOUND_WINDOW = 0.01;       // on mesure le volume par tranches de 10 ms
  const SOUND_SUSTAIN = 4;         // 4 tranches de suite (40 ms) au-dessus du seuil : un petit « clic » isolé ne compte pas
  const SOUND_BACKOFF = 0.03;      // on démarre un tout petit peu avant, pour ne pas couper l'attaque (secondes)
  const SOUND_MAX_LEAD = 30;       // on cherche le premier son dans les 30 premières secondes

  // chans : tableaux de valeurs audio (un par canal), rate : échantillons par seconde. Renvoie le temps du premier son, ou -1.
  function findFirstSound(chans, rate) {
    const len = chans.length ? chans[0].length : 0;
    const win = Math.max(1, Math.round(SOUND_WINDOW * rate));
    const count = Math.floor(Math.min(len, Math.ceil(40 * rate)) / win);
    if (!count) return -1;
    const rms = new Float32Array(count);
    for (let k = 0; k < count; k++) {
      let sum = 0;
      for (let c = 0; c < chans.length; c++) {
        const ch = chans[c];
        for (let j = k * win; j < (k + 1) * win; j++) sum += ch[j] * ch[j];
      }
      rms[k] = Math.sqrt(sum / (win * chans.length));
    }
    const sorted = Array.from(rms).sort((x, y) => x - y);
    const ref = sorted[Math.min(count - 1, Math.floor(count * 0.9))];    // volume habituel
    const thr = Math.max(SOUND_MIN, SOUND_REL * ref);
    const maxK = Math.min(count, Math.floor(SOUND_MAX_LEAD / SOUND_WINDOW));
    let run = 0;
    for (let k = 0; k < maxK; k++) {
      if (rms[k] >= thr) {
        run++;
        if (run >= SOUND_SUSTAIN) return Math.max(0, ((k - run + 1) * win) / rate - SOUND_BACKOFF);
      } else run = 0;
    }
    return -1;
  }

  const leadCache = new Map();     // adresse -> { lead, note, ok } (un échec n'est pas gardé : on réessaiera)

  // Analyse un fichier audio (ou son début) : { lead, note, ok }
  async function leadFromBuffer(buf) {
    const Ctx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!Ctx) return { lead: 0, note: 'analyse non disponible sur ce navigateur', ok: false };
    const ctx = new Ctx(1, 1, 22050);
    const data = await new Promise((resolve, reject) => {
      const r = ctx.decodeAudioData(buf, resolve, reject);
      if (r && typeof r.then === 'function') r.then(resolve, reject);
    });
    const chans = [];
    for (let c = 0; c < data.numberOfChannels; c++) chans.push(data.getChannelData(c));
    const t = findFirstSound(chans, data.sampleRate);
    return t < 0 ? { lead: 0, note: 'aucun son trouvé', ok: true } : { lead: t, note: 'son trouvé', ok: true };
  }

  function audioLead(url) {
    if (leadCache.has(url)) return leadCache.get(url);
    const p = (async () => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 15000);
      try {
        const res = await fetch(viaRelay(url, false), { signal: ctl.signal });
        if (!res.ok) { leadRelay.fail(); return { lead: 0, note: 'relais : erreur ' + res.status, ok: false }; }
        const buf = await res.arrayBuffer();
        leadRelay.ok();
        return await leadFromBuffer(buf);
      } catch (e) {
        if (!(e && e.name === 'AbortError')) leadRelay.fail();
        return { lead: 0, note: 'analyse impossible : ' + (e && e.message ? e.message : e), ok: false };
      } finally { clearTimeout(timer); }
    })();
    leadCache.set(url, p);
    p.then((r) => { if (!r.ok) leadCache.delete(url); });
    return p;
  }

  async function prepareAudio(url, forcedStart) {
    const leadReq = SPEED && leadRelay.up() ? audioLead(url) : null;
    const [local, leadRes] = await Promise.all([
      Promise.race([fetchAudioBlob(url), sleep(5000).then(() => '')]),
      leadReq ? Promise.race([leadReq, sleep(12000).then(() => ({ lead: 0, note: 'relais trop lent', ok: false }))]) : null
    ]);
    let lead = 0;
    if (SPEED) {
      let res = leadRes;
      // Le début du fichier n'a pas pu être analysé, mais le fichier entier est là : on l'analyse lui
      const rec = audioBlobs.get(url);
      if ((!res || !res.ok) && rec && rec.blob) {
        try { res = await leadFromBuffer(await rec.blob.arrayBuffer()); res.note += ' (fichier entier)'; } catch (e) { /* ignoré */ }
      }
      if (res) {
        lead = res.lead;
        leadText.set(url, lead.toFixed(2).replace('.', ',') + ' s (' + res.note + ') · fichier ' + (local ? 'complet' : 'lu en direct'));
      }
    }
    return new Promise((resolve) => {
      let finished = false;
      const finish = (ok) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        audio.removeEventListener('loadedmetadata', onReady);
        audio.removeEventListener('canplay', onReady);
        audio.removeEventListener('error', onError);
        resolve(ok);
      };
      const onReady = () => {
        const d = audio.duration;
        if (!Number.isFinite(d) && audio.readyState < 3) return;   // durée pas encore connue

        // Point de départ aléatoire, n'importe où dans l'opening (avec la place pour tout l'extrait)
        const maxStart = Number.isFinite(d) ? Math.max(0, d - snippetSeconds - 0.5) : 30;
        snippetStart = SPEED ? Math.min(lead, Math.max(0, (Number.isFinite(d) ? d : 30) - 1)) : typeof forcedStart === 'number' ? Math.min(Math.max(0, forcedStart), maxStart) : Math.random() * maxStart;
        finish(true);
      };
      const onError = () => { lastFail = 'audio ' + (audio.error ? 'code ' + audio.error.code : 'illisible'); finish(false); };
      const timer = setTimeout(() => { lastFail = 'audio trop lent'; finish(false); }, 15000);

      audio.addEventListener('loadedmetadata', onReady);
      audio.addEventListener('canplay', onReady);
      audio.addEventListener('error', onError);
      audio.pause();
      audio.src = local || url;
      audio.load();
    });
  }

  // Charge un fichier audio en avance : il est déjà là quand on en a besoin
  function preloadAudio(url) {
    fetchAudioBlob(url);
  }

  /* ------------------------------------------------------------------
   * Chargement anticipé : pendant qu'on répond, l'opening suivant est préparé
   * ------------------------------------------------------------------ */
  let prefetch = null;      // { sig, promise }
  const optSig = (o) => JSON.stringify([
    (o.levels ? o.levels.slice() : LEVELS.filter((l) => levels.has(l))).sort(), o.yearMin || 0, o.yearMax || 0,
    (o.genres || []).slice().sort()
  ]);

  function startPrefetch(opts) {
    const sig = optSig(opts);
    if (prefetch && prefetch.sig === sig) return;
    const mine = { sig, promise: null };
    mine.promise = (async () => {
      for (let i = 0; i < 6; i++) {
        try {
          const info = await fetchRandomOpening(opts);
          if (!info) continue;
          preloadAudio(info.url);                       // l'audio se télécharge pendant qu'on cherche les détails
          if (mp.onPrefetched) mp.onPrefetched(info);   // multijoueur : les invités le téléchargent aussi
          await prepareInfo(info);
          return info;
        } catch (err) {
          await sleep(300);
        }
      }
      return null;
    })();
    prefetch = mine;
  }

  /* ------------------------------------------------------------------
   * Nouveau round
   * ------------------------------------------------------------------ */
  function resetVideo() {
    resVideo.pause();
    resVideo.removeAttribute('src');
    resVideo.load();
    resVideo.classList.add('hidden');
    resVideoBtn.textContent = '▶ Voir l\'opening';
  }

  function renderStages() {
    if (!SPEED || !stagesEl) return;
    stagesEl.textContent = '';
    STEPS.forEach((v, i) => {
      const li = document.createElement('li');
      li.textContent = fmtStep(v);
      li.className = 'stage' + (i < stage ? ' past' : '') + (i === stage ? ' current' : '') + (i > stage ? ' locked' : '');
      stagesEl.appendChild(li);
    });
  }

  // Le bouton « Extrait suivant » n'est actif que pendant une manche, tant qu'il reste un extrait à débloquer
  function syncNextStage() {
    if (!nextStageBtn) return;
    nextStageBtn.disabled = !(SPEED && ready && round && !answered && stage < STEPS.length - 1);
  }

  // Débloque l'extrait suivant (après une erreur ou en le demandant) et le joue tout de suite
  function unlockNext() {
    if (!SPEED || !round || answered || stage >= STEPS.length - 1) return;
    stage++;
    snippetSeconds = STEPS[stage];
    audio.pause();
    audio.currentTime = snippetStart;
    renderStages();
    refreshSeek();
    updatePlayBtn();
    syncNextStage();
    audio.play().catch(() => { /* lecture refusée : le bouton Écouter reste dispo */ });
  }

  function resetUI() {
    if (SPEED) { stage = 0; snippetSeconds = STEPS[0]; }
    audio.pause();
    cancelAnimationFrame(rafId);
    round = null;
    lastVerdict = null;
    resultShown = false;
    ready = false;
    fullUnlocked = false;
    usedFull = false;
    lettersShown = false;
    answered = false;
    selectedAnime = null;
    dragging = false;

    playerCard.classList.remove('answered');
    setHintBtn(fullBtn, 'Opening entier', 'locked');
    setHintBtn(lettersBtn, 'Initiales', 'locked');
    setLengthEnabled(!mp.active);        // (un défi passe aussi par mp.active : la durée est fixée par le défi)
    lettersEl.classList.add('hidden');
    lettersEl.textContent = '';

    seek.disabled = true;
    seek.max = String(snippetSeconds);
    seek.value = '0';
    seek.style.setProperty('--p', '0%');
    timeCur.textContent = fmtTime(0, snippetSeconds);
    timeMax.textContent = fmtTime(snippetSeconds, snippetSeconds);

    animeInput.value = '';
    animeInput.disabled = false;
    openingInput.value = '1';
    openingInput.disabled = false;
    submitBtn.disabled = true;
    giveUpBtn.disabled = true;
    syncNextStage();
    answerMsg.textContent = '';
    waitMsg.classList.add('hidden');
    closeSuggestions();

    resultCard.classList.add('hidden');
    scoreboardEl.classList.add('hidden');
    const nextMsg = $('mp-next-msg');
    if (nextMsg) nextMsg.classList.add('hidden');      // correctif : ce message restait affiché après une partie multijoueur
    nextBtn.classList.remove('hidden');
    resetVideo();
    updatePlayBtn();
    renderStages();
  }

  // Cherche un opening jouable (audio chargé). null = annulé, undefined = échec.
  async function acquireRound(id, opts = {}) {
    // L'opening préparé à l'avance est utilisé en priorité (si les réglages n'ont pas changé)
    if (prefetch) {
      const mine = prefetch;
      prefetch = null;
      if (mine.sig === optSig(opts)) {
        const pre = await mine.promise;
        if (id !== roundId) return null;
        if (pre) {
          const ok = await prepareAudio(pre.url);
          if (id !== roundId) return null;
          if (ok) { pre.snippetStart = snippetStart; return pre; }
        }
      }
    }

    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      try {
        const info = await fetchRandomOpening(opts);
        if (id !== roundId) return null;
        if (!info) continue;
        if (mp.onPrefetched) mp.onPrefetched(info);

        const [ok] = await Promise.all([prepareAudio(info.url), prepareInfo(info)]);
        if (id !== roundId) return null;
        if (!ok) {
          console.warn('[Opening Quiz] Audio impossible à charger :', info.anime.title, '·', lastFail);
          if (id === roundId) statusEl.textContent = 'Chargement… (l\'audio de « ' + info.anime.title + ' » ne répond pas : ' + (lastFail || 'raison inconnue') + ')';
          continue;
        }
        info.snippetStart = snippetStart;
        return info;
      } catch (err) {
        console.warn('[Opening Quiz] Erreur de chargement :', err);
        if (id !== roundId) return null;
        await sleep(400);
      }
    }
    return undefined;
  }

  // Le round est prêt : on active l'interface. (opts : réglages à reprendre pour le round suivant)
  function activateRound(info, opts) {
    round = info;
    recent.push(info.recentKey);
    markPlayed(info.themeId);
    if (recent.length > RECENT_MEMORY) recent.shift();

    ready = true;
    audio.currentTime = snippetStart;
    seek.disabled = false;
    refreshSeek();
    playerCard.classList.toggle('nohints', !hintsAllowed);
    setHintBtn(fullBtn, 'Opening entier', hintsAllowed ? 'ready' : 'locked');
    statusEl.textContent = '';
    submitBtn.disabled = false;
    giveUpBtn.disabled = false;
    syncNextStage();
    updatePlayBtn();
    renderStages();
    // Sur téléphone, on ne met pas le curseur dans le champ : cela ouvrirait le clavier tout seul
    if (!coarsePointer) animeInput.focus({ preventScroll: true });

    if (opts) {
      currentOpts = opts;
      startPrefetch(opts);          // on prépare déjà le suivant
    }
  }

  function showLoadError(message) {
    statusEl.textContent = message;
    verdictEl.className = 'verdict hidden';
    detailsEl.textContent = '';
    resCover.classList.add('hidden');
    resMal.classList.add('hidden');
    listBtn.classList.add('hidden');
    resVideoBtn.classList.add('hidden');
    resultCard.classList.remove('hidden');
  }

  async function loadRound() {
    if (mp.active) return;
    clearTimeout(reloadTimer);
    const id = ++roundId;
    resetUI();
    statusEl.textContent = 'Chargement…';

    loadingHold++;
    let info;
    try { info = await acquireRound(id, soloOpts()); } finally { loadingHold--; }
    if (info === null) return;
    if (!info) {
      showLoadError(/ne répond pas/.test(lastFail)
        ? 'AnimeThemes ne répond pas en ce moment : ce n\'est pas un problème de ton site. Patiente quelques minutes puis clique sur « Suivant ».'
        : 'Impossible de charger un opening (' + (lastFail || 'connexion ?') + '). Clique sur « Suivant » pour réessayer.');
      return;
    }
    activateRound(info, soloOpts());
  }

  // Tout ce qu'il faut pour un round à partir d'un identifiant d'opening (défis, import d'un défi)
  async function infoForThemeId(themeId, onUrl) {
    const theme = await fetchTheme(themeId);
    if (!theme || !theme.anime || !usableTheme(theme)) return null;
    if (onUrl) { const c = candidateFromTheme(theme); if (c && c.url) onUrl(c.url); }   // l'audio peut déjà commencer à charger
    const entry = entryInfo(theme.anime);
    indexEntries([entry]);
    const f = findCurated(entry);
    let number = theme.sequence || 1;
    let alts = [];
    let tier = 'hard';
    if (f) {
      const fdata = await resolveCurated(f).catch(() => null);
      const op = fdata && fdata.ops.find((o) => o.themeId === theme.id);
      if (op) { number = op.number; alts = altNumbers(fdata.ops, op); tier = opTier(f, op); }
    } else {
      const fr = await franchiseFor(entry, theme);
      const op = fr.ops.find((o) => o.themeId === theme.id);
      if (op) { number = op.number; alts = altNumbers(fr.ops, op); }
    }
    return infoFromTheme(theme, number, f, { altNumbers: alts, tier });
  }

  // Défis : pendant que l'indexation tourne en arrière-plan, on la met en pause (elle prend la place des requêtes du jeu)
  const withTimeout = (promise, ms) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('délai dépassé')), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });

  // Détails d'un opening de défi, gardés en mémoire (pour pouvoir les préparer pendant le round précédent)
  const chInfo = new Map();          // identifiant d'opening -> { p: promesse de l'info, urlP: promesse de l'adresse audio }
  function chInfoFor(themeId) {
    let ent = chInfo.get(themeId);
    if (ent) return ent;
    let giveUrl;
    const urlP = new Promise((r) => { giveUrl = r; });
    loadingHold++;
    const p = infoForThemeId(themeId, giveUrl);
    p.then(() => { giveUrl(''); }, () => { giveUrl(''); chInfo.delete(themeId); }).then(() => { loadingHold--; });
    ent = { p, urlP };
    chInfo.set(themeId, ent);
    if (chInfo.size > 12) chInfo.delete(chInfo.keys().next().value);
    return ent;
  }

  // À appeler quand le round en cours est lancé : prépare déjà le suivant
  function challengePrefetch(spec) {
    if (!spec) return;
    chInfoFor(spec.id).p.then((info) => {
      if (!info) return;
      prepareInfo(info).catch(() => {});
      preloadAudio(info.url);
    }).catch(() => {});
  }

  // Un round de défi : l'opening, le point de départ et la durée sont imposés.
  // Renvoie l'info du round, null (annulé) ou false (opening introuvable / audio impossible).
  async function challengeRound(spec) {
    const id = ++roundId;
    resetUI();
    applyLength(spec.length, false);
    statusEl.textContent = 'Chargement…';
    lastFail = '';
    loadingHold++;
    try {
      let audioTries = 0;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) {
          statusEl.textContent = 'Chargement… (nouvel essai)';
          await sleep(900 * attempt);
          if (id !== roundId) return null;
        }
        try {
          const ent = chInfoFor(spec.id);
          // l'audio démarre dès que l'adresse est connue, pendant qu'on prépare le reste
          const audioP = ent.urlP.then((u) => (u ? prepareAudio(u, spec.start) : false));
          const info = await withTimeout(ent.p, 25000);
          if (id !== roundId) return null;
          if (!info) { lastFail = 'opening inutilisable'; return false; }
          const [ok] = await Promise.all([audioP, prepareInfo(info)]);
          if (id !== roundId) return null;
          if (!ok) {
            if (++audioTries >= 2) return false;            // l'audio ne charge pas : un seul nouvel essai
            const again = await prepareAudio(info.url, spec.start);
            if (id !== roundId) return null;
            if (!again) return false;
          }
          info.snippetStart = snippetStart;
          activateRound(info, null);
          return info;
        } catch (err) {
          console.warn('[Opening Quiz] Défi : opening impossible à charger :', err);
          chInfo.delete(spec.id);
          if (id !== roundId) return null;
          if (!lastFail) lastFail = 'erreur de chargement';
        }
      }
      return false;
    } finally { loadingHold--; }
  }

  // Un opening au hasard (utilisé pour remplir un défi) ; null si rien n'a pu être chargé
  async function randomOpening(o = {}) {
    for (let i = 0; i < 6; i++) {
      try {
        const info = await fetchRandomOpening({ levels: o.levels, genres: o.genres || [] });
        if (info) return info;
      } catch (err) { await sleep(300); }
    }
    return null;
  }

  // --- Multijoueur : l'hôte tire l'opening, les invités reçoivent le même ---
  async function hostRound(opts) {
    const id = ++roundId;
    resetUI();
    statusEl.textContent = 'Chargement…';
    const info = await acquireRound(id, opts);
    if (!info) return info;
    activateRound(info, opts);
    return info;
  }

  function prepareWaiting(text) {
    ++roundId;
    resetUI();
    statusEl.textContent = text || 'Chargement…';
  }

  async function guestRound(info) {
    const id = ++roundId;
    resetUI();
    statusEl.textContent = 'Chargement…';
    const ok = await prepareAudio(info.url, info.snippetStart);
    if (id !== roundId) return false;
    if (!ok) {
      statusEl.textContent = 'Audio impossible à charger.';
      return false;
    }
    activateRound(info, null);
    return true;
  }

  const serializeInfo = (info) => ({ ...info, anime: { ...info.anime, keys: Array.from(info.anime.keys) } });
  const deserializeInfo = (o) => ({ ...o, anime: { ...o.anime, keys: new Set(o.anime.keys) } });

  /* ------------------------------------------------------------------
   * Autocomplétion : curés + noms déjà croisés (instantané), puis recherche dans tout le catalogue
   * (les saisons d'un même anime sont regroupées en une seule suggestion)
   * ------------------------------------------------------------------ */
  let suggestions = [];
  let activeIndex = -1;
  let searchSeq = 0;
  let searchTimer = 0;
  let searchAbort = null;
  const remoteCache = new Map();          // requête -> suggestions

  function groupRemote(list) {
    const groups = new Map();
    list.forEach((e) => {
      const k = keyOf(e.name);
      const g = groups.get(k);
      if (!g) {
        groups.set(k, { first: e, entries: [e] });
      } else {
        g.entries.push(e);
        if (e.year && (!g.first.year || e.year < g.first.year)) g.first = e;
      }
    });
    return Array.from(groups.values()).map((g) => {
      const e = g.first;
      const title = cleanTitle(e.english || e.name);
      const keys = new Set();
      g.entries.forEach((x) => {
        keys.add(keyOf(x.name));
        if (x.english) keys.add(keyOf(x.english));
      });
      return { title, slug: e.slug, keys: Array.from(keys), nkeys: [norm(title), norm(e.name)] };
    });
  }

  // Noms déjà croisés (recherches précédentes, openings tirés…) : réponse immédiate, sans réseau
  function searchKnown(q) {
    const found = [];
    for (const [slug, v] of nameIndex) {
      const k = norm(v.n);
      const ek = v.e ? norm(v.e) : '';
      if (k.includes(q) || (ek && ek.includes(q))) {
        found.push({ name: v.n, english: v.e, slug, year: v.y, rank: (k.startsWith(q) || ek.startsWith(q)) ? 0 : 1 });
        if (found.length >= 60) break;
      }
    }
    found.sort((a, b) => a.rank - b.rank);
    return groupRemote(found).map((s) => ({ ...s, local: true })).slice(0, 6);
  }

  function searchLocal(query) {
    const q = norm(query);
    if (!q) return [];
    const starts = [];
    const contains = [];
    ANIMES.forEach((f) => {
      if (f.nkeys.some((k) => k.startsWith(q))) starts.push(f);
      else if (f.nkeys.some((k) => k.includes(q))) contains.push(f);
    });
    const curated = [...starts, ...contains].slice(0, 5);
    const extra = q.length >= 2
      ? searchKnown(q).filter((s) => !curated.some((c) => c.keys.some((k) => s.keys.includes(k))))
      : [];
    return [...curated, ...extra].slice(0, 9);
  }

  // Réglage de la recherche en ligne, retenu d'une visite à l'autre : si l'API refuse le filtre « has » ou l'include
  // des synonymes, on le découvre une seule fois (et plus à chaque recherche).
  const SEARCH_INCS = ['animesynonyms', 'synonyms', ''];
  const searchCfg = (() => {
    try {
      const c = JSON.parse(store.get('opening-quiz-searchcfg-v2', '{}'));
      if (!(c.until > Date.now())) return { has: true, inc: 0 };                // périmé : on réessaie
      return { has: c.has !== false, inc: Math.min(Math.max(Number(c.inc) || 0, 0), SEARCH_INCS.length - 1), until: c.until };
    } catch (e) { return { has: true, inc: 0 }; }
  })();

  async function searchRequest(q, signal) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const params = { q, 'page[size]': 12 };
      if (searchCfg.has) params['filter[has]'] = 'animethemes';
      if (SEARCH_INCS[searchCfg.inc]) params.include = SEARCH_INCS[searchCfg.inc];
      const simplest = !searchCfg.has && searchCfg.inc >= SEARCH_INCS.length - 1;
      let res = null, failed = false;
      try { res = await apiFetch('/anime', params, signal, simplest ? 3 : 1); }
      catch (e) { if ((e && e.name === 'AbortError') || simplest) throw e; failed = true; }
      const refused = res && (res.status === 400 || res.status === 422);
      const serverError = failed || (res && res.status >= 500);
      if (!refused && !serverError) return res;
      if (simplest) return res;
      // On simplifie : d'abord sans les noms alternatifs, puis sans le filtre « has »
      if (searchCfg.inc < SEARCH_INCS.length - 1) searchCfg.inc = SEARCH_INCS.length - 1;
      else searchCfg.has = false;
      searchCfg.until = Math.min(searchCfg.until || Infinity, Date.now() + (serverError ? 3 * 3600 * 1000 : 7 * 24 * 3600 * 1000));
      store.set('opening-quiz-searchcfg-v2', JSON.stringify(searchCfg));
    }
    return null;
  }

  let searching = false;             // une recherche en ligne est en cours (affiche « Recherche… »)
  let searchDiag = '';               // ligne de diagnostic TEMPORAIRE affichée sous les suggestions

  async function remoteSearch(query, seq) {
    const qn = norm(query);
    if (remoteCache.has(qn)) { mergeSuggestions(remoteCache.get(qn)); return; }
    if (Date.now() < searchDownUntil) return;                // service de recherche en panne : suggestions locales seulement

    if (searchAbort) searchAbort.abort();
    searchAbort = new AbortController();
    const signal = searchAbort.signal;

    loadingHold++;                   // l'indexation de fond se met en pause : elle ralentirait la recherche
    searching = true;
    renderSuggestions();
    const tSearch = Date.now();
    searchDiag = '';
    try {
      const res = await searchRequest(query, signal);
      if (!res || !res.ok) { searchDiag = 'diag : ' + ((Date.now() - tSearch) / 1000).toFixed(1) + ' s · réponse ' + (res ? res.status : 'aucune'); return; }

      const raw = (await res.json()).anime || [];
      searchDiag = 'diag : ' + ((Date.now() - tSearch) / 1000).toFixed(1) + ' s · include=' + (SEARCH_INCS[searchCfg.inc] || 'aucun') + ' · filtre has=' + searchCfg.has
        + ' · clés reçues : ' + (raw[0] ? Object.keys(raw[0]).join(',') : '-')
        + ' · synonymes : ' + raw.slice(0, 4).map((a) => String(a.name || '').slice(0, 14) + '=' + synsOf(a).length + (synsOf(a)[0] ? '[' + String(synsOf(a)[0].type) + ']' : '')).join(' | ');
      const entries = raw.map(entryInfo);
      indexEntries(entries);
      const groups = groupRemote(entries);
      remoteCache.set(qn, groups);
      if (remoteCache.size > 120) remoteCache.delete(remoteCache.keys().next().value);
      if (seq !== searchSeq || selectedAnime) return;   // résultat périmé

      mergeSuggestions(groups);
    } catch (err) {
      if (err.name !== 'AbortError') { searchDownUntil = Date.now() + 45000; console.warn('[Opening Quiz] Recherche impossible :', err); }
    } finally {
      loadingHold--;
      if (seq === searchSeq) { searching = false; renderSuggestions(); }
    }
  }

  function mergeSuggestions(remote) {
    const base = suggestions.filter((s) => s.local).map((b) => {
      if (ANIMES.includes(b)) return b;                     // les animes de la liste gardent leur titre
      const r = remote.find((x) => b.keys.some((k) => x.keys.includes(k)));
      return r && r.title !== b.title ? { ...b, title: r.title } : b;   // un nom plus récent (anglais) remplace l'ancien
    });
    const extras = remote.filter((r) => !base.some((b) => b.keys.some((k) => r.keys.includes(k))));
    suggestions = [...base, ...extras].slice(0, 10);
    if (activeIndex < 0 || activeIndex >= suggestions.length) activeIndex = suggestions.length ? 0 : -1;
    renderSuggestions();
  }

  function renderSuggestions() {
    suggestionsEl.textContent = '';
    suggestions.forEach((a, i) => {
      const li = document.createElement('li');
      li.textContent = a.title;
      li.setAttribute('role', 'option');
      if (i === activeIndex) li.classList.add('active');
      // "mousedown" évite de perdre le focus du champ (et fonctionne aussi au toucher)
      li.addEventListener('mousedown', (e) => {
        e.preventDefault();
        chooseSuggestion(a);
      });
      suggestionsEl.appendChild(li);
    });
    if (searchDiag && !searching) {
      const d = document.createElement('li');
      d.textContent = searchDiag;
      d.className = 'searching';
      d.setAttribute('data-no-i18n', '');
      d.style.fontSize = '0.7rem';
      suggestionsEl.appendChild(d);
    }
    if (searching) {
      const li = document.createElement('li');
      li.textContent = 'Recherche…';
      li.className = 'searching';
      li.setAttribute('aria-disabled', 'true');
      suggestionsEl.appendChild(li);
    }
    const open = suggestions.length > 0 || searching || !!searchDiag;
    suggestionsEl.classList.toggle('hidden', !open);
    animeInput.setAttribute('aria-expanded', String(open));
  }

  function closeSuggestions() {
    suggestions = [];
    activeIndex = -1;
    suggestionsEl.classList.add('hidden');
    suggestionsEl.textContent = '';
    animeInput.setAttribute('aria-expanded', 'false');
  }

  function chooseSuggestion(anime) {
    selectedAnime = anime;
    animeInput.value = anime.title;
    answerMsg.textContent = '';
    searchSeq++;                                    // annule les recherches en cours
    searching = false;
    searchDiag = '';
    clearTimeout(searchTimer);
    closeSuggestions();
  }

  animeInput.addEventListener('input', () => {
    selectedAnime = null;
    answerMsg.textContent = '';
    const query = animeInput.value;
    const seq = ++searchSeq;

    suggestions = searchLocal(query);
    activeIndex = suggestions.length ? 0 : -1;
    renderSuggestions();

    clearTimeout(searchTimer);
    if (norm(query).length >= 2) {
      searchTimer = setTimeout(() => remoteSearch(query, seq), SEARCH_DELAY);
    }
  });

  animeInput.addEventListener('keydown', (e) => {
    if (suggestionsEl.classList.contains('hidden')) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      activeIndex = (activeIndex + 1) % suggestions.length;
      renderSuggestions();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      activeIndex = (activeIndex - 1 + suggestions.length) % suggestions.length;
      renderSuggestions();
    } else if (e.key === 'Enter') {
      if (activeIndex >= 0) {
        e.preventDefault();
        chooseSuggestion(suggestions[activeIndex]);
      }
    } else if (e.key === 'Escape') {
      closeSuggestions();
    }
  });

  animeInput.addEventListener('blur', () => setTimeout(closeSuggestions, 150));

  /* ------------------------------------------------------------------
   * Historique des réponses (petite frise, en bas de page)
   * ------------------------------------------------------------------ */
  const HIST_LABEL = { correct: 'Correct', presque: 'Presque', faux: 'Faux', gaveup: 'Abandon' };

  function pushHistory(cls) {
    history.push(cls);
    if (history.length > HISTORY_MAX) history.shift();
    streak = cls === 'correct' ? streak + 1 : 0;

    historyEl.textContent = '';
    history.forEach((c) => {
      const s = document.createElement('span');
      s.className = 'h ' + c;
      s.title = HIST_LABEL[c];
      historyEl.appendChild(s);
    });
    streakEl.textContent = streak > 1 ? 'Série : ' + streak : '';
    document.dispatchEvent(new CustomEvent('oq:history'));
  }

  /* ------------------------------------------------------------------
   * Fin d'un round : validation ou abandon, puis affichage du résultat
   * ------------------------------------------------------------------ */
  function judge(guess, num, gaveUp) {
    if (gaveUp) return { cls: 'gaveup', label: 'Abandon' };
    const animeOk = guess.keys.some((k) => round.anime.keys.has(k));
    // Deux openings qui portent la même musique sont tous les deux acceptés.
    // Si l'option « deviner le numéro » est décochée, seul l'anime compte.
    const numOk = !guessNumber || num === round.number || (round.altNumbers || []).includes(num);
    if (animeOk && numOk) return { cls: 'correct', label: 'Correct' };
    if (animeOk) return { cls: 'presque', label: 'Presque' };
    return { cls: 'faux', label: 'Faux' };
  }

  function addDetail(label, value) {
    const li = document.createElement('li');
    const strong = document.createElement('strong');
    strong.textContent = label;
    const val = document.createElement('span');
    val.textContent = ' ' + value;
    li.appendChild(strong);
    li.appendChild(val);
    detailsEl.appendChild(li);
    return { li, val };
  }

  function showVideo(autoplay) {
    if (!round || !round.videoUrl) return;
    audio.pause();
    resVideo.src = round.videoUrl;
    resVideo.classList.remove('hidden');
    resVideoBtn.textContent = '✕ Masquer la vidéo';
    if (autoplay) {
      const p = resVideo.play();
      if (p && p.catch) p.catch(() => { /* lecture refusée par le navigateur : le bouton lecture reste dispo */ });
    }
  }

  function showResult() {
    if (!round || !answered || resultShown || !lastVerdict) return;
    resultShown = true;
    waitMsg.classList.add('hidden');
    const { cls, label } = lastVerdict;

    verdictEl.textContent = label;
    verdictEl.className = 'verdict ' + cls;

    detailsEl.textContent = '';
    addDetail('Anime', round.anime.title);
    const same = round.altNumbers && round.altNumbers.length
      ? ' (même musique que le n°' + round.altNumbers.join(', n°') + ')' : '';
    addDetail('Opening', round.number + same);
    const song = [round.songTitle, round.artists.length ? '— ' + round.artists.join(', ') : '']
      .filter(Boolean).join(' ');
    if (song) addDetail('Musique', song);
    const date = fmtDate(round.season, round.year);
    if (date) addDetail('Sortie', date);
    if (SPEED) {
      if (lastVerdict.cls === 'correct') addDetail('Trouvé à', fmtStep(STEPS[lastVerdict.stage]));
      if (SPEED && DEBUG_LEAD) addDetail('Début du son', leadText.get(round.url) || 'non analysé');
      addDetail('Points', String(lastVerdict.points || 0));
    }
    const diff = addDetail('Difficulté', '');
    const pill = document.createElement('span');
    pill.className = 'pill ' + round.tier;
    pill.textContent = TIER_LABEL[round.tier] || '';
    diff.val.textContent = ' ';
    diff.val.appendChild(pill);

    // Couverture et liens
    if (round.cover) {
      resCover.src = round.cover;
      resCover.alt = 'Couverture : ' + round.anime.title;
      resCover.classList.remove('hidden');
    } else {
      resCover.classList.add('hidden');
    }
    // Lien MyAnimeList (à défaut, une recherche MyAnimeList sur le titre)
    resMal.href = round.mal || ('https://myanimelist.net/anime.php?q=' + encodeURIComponent(round.anime.title));
    resMal.classList.remove('hidden');
    listBtn.classList.remove('hidden');
    document.dispatchEvent(new CustomEvent('oq:result'));
    resVideoBtn.classList.toggle('hidden', !round.videoUrl);

    resultCard.classList.remove('hidden');
    if (!mp.active) nextBtn.focus({ preventScroll: true });
    resultCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    // La vidéo se lance toute seule (option « Vidéo automatique »)
    if (autoVideo && round.videoUrl) showVideo(true);

    // Le lecteur passe sur l'opening entier, sans le lancer : on reste à l'endroit de l'extrait
    fullUnlocked = true;
    setLengthEnabled(false);
    refreshSeek();

    pushHistory(cls);

    // Petite fête quand tout est bon (effet défini dans js/fx.js)
    if (cls === 'correct' && typeof window.fxBurst === 'function') {
      const r = verdictEl.getBoundingClientRect();
      window.fxBurst(r.left + r.width / 2, r.top + r.height / 2, 22);
    }
  }

  function finishRound(guess, num, gaveUp) {
    answered = true;
    answerMsg.textContent = '';
    animeInput.disabled = true;
    openingInput.disabled = true;
    submitBtn.disabled = true;
    giveUpBtn.disabled = true;
    syncNextStage();
    closeSuggestions();
    playerCard.classList.add('answered');
    const hints = lettersShown ? 2 : (usedFull ? 1 : 0);      // 0 aucun indice, 1 opening entier, 2 initiales
    lastVerdict = { ...judge(guess, num, gaveUp), hints };
    if (SPEED) {
      lastVerdict.stage = stage;
      lastVerdict.points = lastVerdict.cls === 'correct' ? STEP_POINTS[stage] : 0;
      speedScore += lastVerdict.points;
      if (scoreEl) scoreEl.textContent = 'Score : ' + speedScore;
      renderStages();
    }

    if (mp.active && mp.revealed) {
      // La révélation est déjà passée (chargement lent de cet opening) : on affiche le résultat tout de suite
      showResult();
      return;
    }
    if (mp.active) {
      // Multijoueur : on garde la réponse pour soi jusqu'à ce que tout le monde ait validé
      waitMsg.textContent = 'Réponse envoyée. En attente des autres joueurs…';
      waitMsg.classList.remove('hidden');
      if (mp.onAnswer) mp.onAnswer(lastVerdict.cls, hints);
      return;
    }
    showResult();
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!round || answered) return;

    // Anime : soit choisi dans la liste, soit tapé exactement
    let guess = selectedAnime;
    if (!guess) {
      const typed = norm(animeInput.value);
      guess = typed
        ? (suggestions.find((s) => s.nkeys.includes(typed)) || ANIMES.find((f) => f.nkeys.includes(typed)))
        : null;
    }
    if (!guess) {
      answerMsg.textContent = 'Choisis un anime dans la liste.';
      animeInput.focus();
      return;
    }

    let num = null;
    if (guessNumber) {
      num = parseInt(openingInput.value, 10);
      if (Number.isNaN(num) || num < 1) {
        answerMsg.textContent = 'Numéro d\'opening invalide.';
        openingInput.focus();
        return;
      }
    }

    if (SPEED) {
      const v = judge(guess, num, false);
      if (v.cls !== 'correct' && stage < STEPS.length - 1) {
        answerMsg.textContent = v.cls === 'presque' ? 'Bon anime, mauvais numéro. Extrait suivant débloqué !' : 'Raté ! Extrait suivant débloqué.';
        animeInput.value = '';
        selectedAnime = null;
        closeSuggestions();
        unlockNext();
        return;
      }
    }
    finishRound(guess, num, false);
  });

  if (nextStageBtn) nextStageBtn.addEventListener('click', () => { if (!nextStageBtn.disabled) unlockNext(); });

  giveUpBtn.addEventListener('click', () => {
    if (!round || answered) return;
    finishRound(null, null, true);
  });

  nextBtn.addEventListener('click', () => {
    if (mp.active) {
      if (mp.onNext) mp.onNext();
    } else {
      loadRound();
    }
  });

  /* ------------------------------------------------------------------
   * Vidéo de l'opening
   * ------------------------------------------------------------------ */
  resVideoBtn.addEventListener('click', () => {
    if (!round || !round.videoUrl) return;
    if (resVideo.classList.contains('hidden')) showVideo(true);
    else resetVideo();
  });
  resVideo.addEventListener('play', () => audio.pause());

  /* ------------------------------------------------------------------
   * API partagée avec js/lists.js, js/library.js et js/multi.js
   * ------------------------------------------------------------------ */
  window.OQ = {
    ANIMES, LEVELS, SEASON_FR, TIER_LABEL, BAD_FORMATS,
    norm, baseKey, keyOf, cleanTitle, fmtDate,
    entryInfo, computeOps, altNumbers, findCurated, opTier, tierSet, resolveCurated, indexEntries,
    fetchVariants, fetchTheme, fetchAnimeDetails, candidateFromTheme, usableTheme,
    entryFromRound,
    mp,
    // Multijoueur
    bindVideoVolume, hostRound, guestRound, prepareWaiting, showResult, serializeInfo, deserializeInfo, preloadAudio,
    enterMulti(settings) {
      mp.active = true;
      document.body.classList.add('is-multi');
      hintsAllowed = settings.hints !== false;
      applyGuessNumber(settings.guessNumber !== false, false);
      optNumber.disabled = true;
      applyLength(settings.length, false);
      setLengthEnabled(false);
    },
    exitMulti() {
      mp.active = false;
      mp.onAnswer = null;
      mp.onNext = null;
      mp.onPrefetched = null;
      document.body.classList.remove('is-multi');
      nextBtn.textContent = 'Suivant ➜';
      hintsAllowed = true;
      optNumber.disabled = false;
      applyGuessNumber(store.get('opening-quiz-guessnumber', '1') !== '0', false);
      applyLength(savedLength(), false);
      loadRound();
    },
    setHintsAllowed(v) { hintsAllowed = !!v; },
    getRound: () => round,
    isAnswered: () => answered,
    forceGiveUp() { if (round && !answered) finishRound(null, null, true); },
    nextBtn,
    pauseGame() { audio.pause(); resVideo.pause(); },
    // Défis et genres
    challengeRound, challengePrefetch, getLastFail: () => lastFail, infoForThemeId, randomOpening,
    getLevels: () => LEVELS.filter((l) => levels.has(l)),
    getYears: () => ({ min: yearSel.min, max: yearSel.max }),
    setYears: (min, max) => {
      yearSel.min = min > 0 ? Math.floor(min) : 0;
      yearSel.max = max > 0 ? Math.floor(max) : 0;
      if (yearSel.min && yearSel.max && yearSel.min > yearSel.max) { const t = yearSel.min; yearSel.min = yearSel.max; yearSel.max = t; }
      store.set(YEAR_KEY, yearSel.min + '-' + yearSel.max);
      if (!mp.active) scheduleReload();
    },
    getGenres: () => Array.from(genreSel),
    setGenres(list) {
      genreSel.clear();
      (list || []).forEach((g) => { if (GENRE_IDS.has(g)) genreSel.add(g); });
      store.set(GENRE_KEY, Array.from(genreSel).join(','));
      if (!mp.active) scheduleReload();
    },
    genreCount: (list) => ANIMES.filter((f) => !f._dead && !OV_EXCLUDED_ANIMES.has(f.slug) && f.genres.some((g) => (list || []).includes(g))).length
  };

  /* ------------------------------------------------------------------
   * Démarrage
   * ------------------------------------------------------------------ */
  loadIndexCache();
  updateLevelUI();
  renderCounts();
  loadRound();
  // L'indexation de fond démarre bien après le premier chargement, et pas du tout si l'API a eu des difficultés récemment
  setTimeout(() => { if (Date.now() > Number(store.get('opening-quiz-index-cooldown', '0'))) runIndex(); }, 20000);
})();
