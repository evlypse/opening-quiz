/*
 * ACCÈS À ANIMETHEMES PAR GRAPHQL
 * -------------------------------
 * AnimeThemes a abandonné son ancienne API (api.animethemes.moe, qui répond maintenant « 503 » à tout le monde) au profit
 * d'une API GraphQL (graphql.animethemes.moe). Ce fichier fait le pont : le reste du site continue de demander les données
 * « à l'ancienne » (/anime/…, /animetheme/…) ; ce module traduit chaque demande en requête GraphQL, puis remet la réponse
 * dans la forme que le site connaît déjà.
 *
 * Comme je ne connais pas par cœur les noms exacts des champs de la nouvelle API, le module LIT d'abord le schéma de l'API
 * (« introspection », une fois par jour, retenue dans le navigateur) et n'écrit que des requêtes avec des champs qui existent.
 *
 * Si ça ne marche pas : ouvre gql-test.html sur ton site, il affiche un diagnostic complet.
 */
(() => {
  'use strict';

  const ENDPOINTS = ['https://graphql.animethemes.moe/', 'https://graphql.animethemes.moe/graphql'];
  const RELAY = 'https://opening-proxy.lansorrien.workers.dev/';   // relais Cloudflare (secours si le navigateur est bloqué)
  const NORELAY = /[?&]norelay\b/.test(location.search);
  const SCHEMA_KEY = 'opening-quiz-gqlschema-v2';
  const SCHEMA_TTL = 24 * 3600 * 1000;

  const js = (v) => JSON.stringify(v);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignoré */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* ignoré */ } }
  };

  const state = { transport: null, schema: null, lastError: '', log: [] };
  const note = (m) => { state.log.push(m); if (state.log.length > 60) state.log.shift(); };

  /* ------------------------------------------------------------------
   * Transport : direct d'abord, relais Cloudflare en secours
   * ------------------------------------------------------------------ */
  let transportMock = null;      // pour les tests

  async function rawPost(url, body, signal) {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body, signal });
    return res;
  }

  async function post(query, signal) {
    if (transportMock) return transportMock(query);
    const body = js({ query });
    const plans = [];
    const eps = state.transport ? [state.transport.ep] : ENDPOINTS;
    const prefer = state.transport ? state.transport.via : null;
    eps.forEach((ep) => {
      const direct = { ep, via: 'direct', url: ep };
      const relay = { ep, via: 'relay', url: RELAY + '?gql=1&ep=' + encodeURIComponent(ep) };
      if (prefer === 'relay') plans.push(relay, direct); else plans.push(direct);
      if (prefer !== 'relay' && !NORELAY) plans.push(relay);
    });
    let lastErr = null;
    for (const p of plans) {
      try {
        const res = await rawPost(p.url, body, signal);
        if (res.status === 404 || res.status === 405) { lastErr = new Error('GraphQL ' + res.status + ' (' + p.ep + ')'); continue; }
        if (res.status >= 500 || res.status === 429 || res.status === 403) { lastErr = new Error('GraphQL ' + res.status + ' (' + p.via + ')'); continue; }
        let json = null;
        try { json = await res.json(); } catch (e) { lastErr = new Error('Réponse GraphQL illisible (' + p.via + ')'); continue; }
        if (!state.transport || state.transport.url !== p.url) { state.transport = { ep: p.ep, via: p.via, url: p.url }; note('transport : ' + p.via + ' ' + p.ep); }
        return json;
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        lastErr = e;
        note('échec ' + p.via + ' ' + p.ep + ' : ' + (e && e.message));
      }
    }
    state.transport = null;
    throw lastErr || new Error('GraphQL injoignable');
  }

  async function gql(query, signal) {
    const json = await post(query, signal);
    if (json && json.errors && json.errors.length && !(json.data && Object.values(json.data).some((v) => v !== null))) {
      const msg = json.errors.map((e) => e.message).join(' | ').slice(0, 300);
      state.lastError = msg;
      const err = new Error('GraphQL : ' + msg);
      err.gqlErrors = json.errors;
      throw err;
    }
    return json.data || {};
  }

  /* ------------------------------------------------------------------
   * Schéma (introspection)
   * ------------------------------------------------------------------ */
  const TREF = 'kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } }';
  const INTRO = '{ __schema { queryType { name } types { kind name possibleTypes { name } enumValues { name }'
    + ' fields { name args { name type { ' + TREF + ' } } type { ' + TREF + ' } }'
    + ' inputFields { name type { ' + TREF + ' } } } } }';

  function base(ref) {
    let list = false, r = ref;
    while (r && (r.kind === 'NON_NULL' || r.kind === 'LIST')) { if (r.kind === 'LIST') list = true; r = r.ofType; }
    return { t: r ? r.name : null, k: r ? r.kind : null, l: list };
  }

  function parseSchema(data) {
    const sc = data && data.__schema;
    if (!sc) throw new Error('Schéma illisible');
    const S = { q: sc.queryType.name, types: {} };
    sc.types.forEach((t) => {
      if (!t.name || t.name.startsWith('__')) return;
      const T = { k: t.kind, f: {}, i: {}, e: [], p: [] };
      (t.fields || []).forEach((f) => {
        const b = base(f.type);
        const a = {};
        (f.args || []).forEach((x) => { a[x.name] = base(x.type).t; });
        T.f[f.name] = { t: b.t, k: b.k, l: b.l, a };
      });
      (t.inputFields || []).forEach((f) => { const b = base(f.type); T.i[f.name] = { t: b.t, k: b.k }; });
      (t.enumValues || []).forEach((e) => T.e.push(e.name));
      (t.possibleTypes || []).forEach((p) => T.p.push(p.name));
      S.types[t.name] = T;
    });
    return S;
  }

  async function ensureSchema(signal) {
    if (state.schema) return state.schema;
    try {
      const c = JSON.parse(store.get(SCHEMA_KEY) || 'null');
      if (c && c.stamp && Date.now() - c.stamp < SCHEMA_TTL && c.schema && c.schema.types) { state.schema = c.schema; return c.schema; }
    } catch (e) { /* cache illisible */ }
    const data = await gql(INTRO, signal);
    const S = parseSchema(data);
    state.schema = S;
    store.set(SCHEMA_KEY, js({ stamp: Date.now(), schema: S }));
    note('schéma lu : ' + Object.keys(S.types).length + ' types');
    return S;
  }

  /* ------------------------------------------------------------------
   * Construction des requêtes (uniquement avec des champs qui existent)
   * ------------------------------------------------------------------ */
  const isLeaf = (S, f) => f && (f.k === 'SCALAR' || f.k === 'ENUM');

  function build(S, typeName, spec, o) {
    const T = S.types[typeName];
    if (!T) return '';
    const out = [];
    for (const item of spec) {
      if (typeof item === 'string' || Array.isArray(item)) {
        const names = [].concat(item);
        const nm = names.find((n) => isLeaf(S, T.f[n]));
        if (nm) out.push(nm);
        continue;
      }
      const names = [].concat(item.f);
      const nm = names.find((n) => T.f[n] && !isLeaf(S, T.f[n]));
      if (!nm) continue;
      const f = T.f[nm];
      const target = S.types[f.t];
      if (!target) continue;
      let inner = '';
      if (target.f.nodes && target.f.nodes.t) inner = 'nodes { ' + build(S, target.f.nodes.t, item.s, o) + ' }';
      else if (target.k === 'UNION' || target.k === 'INTERFACE') {
        const parts = (target.p || []).map((pt) => { const x = build(S, pt, item.s, o); return x ? '... on ' + pt + ' { ' + x + ' }' : ''; }).filter(Boolean);
        const direct = target.k === 'INTERFACE' ? build(S, f.t, item.s, o) : '';
        inner = (direct + ' ' + parts.join(' ')).trim();
      } else inner = build(S, f.t, item.s, o);
      if (!inner.trim() || inner.trim() === 'nodes {  }') continue;
      const args = f.l && f.a.first !== undefined && !(o && o.noFirst) ? '(first: ' + (item.n || 100) + ')' : '';
      out.push(nm + args + ' { ' + inner + ' }');
    }
    return out.join(' ');
  }

  // Ce que la demande « à l'ancienne » veut recevoir (d'après son paramètre include)
  function wants(inc) {
    const s = String(inc || '');
    return {
      themes: /(^|,)animethemes/.test(s),
      anime: /(^|,)anime(,|\.|$)/.test(s),
      entries: /animethemeentries/.test(s),
      videos: /videos/.test(s),
      audio: /audio/.test(s),
      song: /song/.test(s),
      artists: /artists|performances/.test(s),
      resources: /resources/.test(s),
      images: /images/.test(s),
      syn: /synonyms/.test(s)
    };
  }

  const SYN = { f: ['synonyms', 'animesynonyms'], s: ['text', 'type'] };

  function videoSpec(w) {
    const s = ['link', 'basename', 'resolution', 'nc', 'source', 'subbed', 'lyrics', 'overlap', 'size', 'tags'];
    if (w.audio) s.push({ f: 'audio', s: ['link'] });
    return s;
  }
  function entrySpec(w) {
    const s = [['id', 'entry_id'], 'version', 'episodes', 'nsfw', 'spoiler'];
    if (w.videos || w.audio) s.push({ f: 'videos', s: videoSpec(w) });
    return s;
  }
  function songSpec(w) {
    const s = ['title'];
    if (w.artists) {
      s.push({ f: 'artists', s: ['name', 'slug'] });
      s.push({ f: 'performances', s: ['as', { f: 'artist', s: ['name', 'slug'] }] });
    }
    return s;
  }
  function themeSpec(w, withAnime) {
    const s = [['id', 'theme_id'], 'type', 'sequence', 'slug', 'group', { f: 'group', s: ['name', 'slug'] }];
    if (w.song || w.artists) s.push({ f: 'song', s: songSpec(w) });
    if (w.entries || w.videos || w.audio) s.push({ f: 'animethemeentries', s: entrySpec(w) });
    if (withAnime) s.push({ f: 'anime', s: animeSpec({ syn: true, images: w.images, resources: w.resources }, false) });
    return s;
  }
  function animeSpec(w, withThemes) {
    const s = [['id', 'anime_id'], 'name', 'title', { f: 'title', s: ['romaji', 'english', 'native'] }, 'slug', 'year', 'season', ['media_format', 'format', 'mediaFormat']];
    if (w.syn) s.push(SYN);
    if (w.resources) s.push({ f: 'resources', s: ['link', 'site', ['external_id', 'externalId']] });
    if (w.images) s.push({ f: 'images', s: ['link', 'facet'] });
    if (withThemes && w.themes) s.push({ f: 'animethemes', s: themeSpec(w, false) });
    return s;
  }

  function rootField(S, names) {
    const Q = S.types[S.q];
    const nm = names.find((n) => Q && Q.f[n]);
    return nm ? { name: nm, f: Q.f[nm] } : null;
  }

  // Filtre « champ = valeur » écrit selon ce que le schéma accepte ; '' si impossible
  function filterLit(S, rf, cond) {
    const ft = rf.f.a.filter;
    const T = ft && S.types[ft];
    if (!T) return '';
    const parts = [];
    for (const [k, v] of Object.entries(cond)) {
      const inp = T.i[k];
      if (!inp) return '';
      const IT = S.types[inp.t];
      const lit = (leaf) => (leaf && leaf.k === 'ENUM' ? String(v) : (typeof v === 'number' ? String(v) : js(v)));
      if (IT && IT.k === 'INPUT_OBJECT' && IT.i.eq) {
        const eq = IT.i.eq; const ET = S.types[eq.t];
        parts.push(k + ': {eq: ' + lit(ET || { k: eq.k }) + '}');
      } else parts.push(k + ': ' + lit(IT || { k: inp.k }));
    }
    return parts.length ? 'filter: {' + parts.join(', ') + '}' : '';
  }

  /* ------------------------------------------------------------------
   * Traduction des réponses vers la forme que le site connaît
   * ------------------------------------------------------------------ */
  const list = (x) => (Array.isArray(x) ? x : x && Array.isArray(x.nodes) ? x.nodes : []);
  const cap = (s) => (s ? String(s).charAt(0).toUpperCase() + String(s).slice(1).toLowerCase() : s);
  const FORMATS = { TV: 'TV', TV_SHORT: 'TV Short', MOVIE: 'Movie', OVA: 'OVA', ONA: 'ONA', SPECIAL: 'Special', MUSIC: 'Music', MUSIC_VIDEO: 'Music' };
  const fmtFormat = (s) => (!s ? s : FORMATS[String(s).toUpperCase()] || String(s).replace(/_/g, ' '));
  const fmtSite = (s) => (/^(mal|myanimelist)$/i.test(String(s)) ? 'MyAnimeList' : s);
  const fmtFacet = (s) => (s ? String(s).replace(/_/g, ' ').toLowerCase().replace(/(^| )(\w)/g, (m, a, b) => a + b.toUpperCase()) : s);
  const fmtSynType = (s) => (s ? cap(s) : s);

  function normAnime(n) {
    if (!n) return n;
    const title = n.title;
    const tobj = title && typeof title === 'object' ? title : null;
    const name = n.name || (typeof title === 'string' ? title : tobj && (tobj.romaji || tobj.english || tobj.native)) || '';
    let syn = list(n.synonyms || n.animesynonyms).map((s) => ({ text: s.text, type: fmtSynType(s.type) }));
    const eng = tobj && tobj.english;
    if (eng && !syn.some((s) => s.text === eng)) syn = [{ text: eng, type: 'English' }].concat(syn);
    const out = {
      id: n.id !== undefined ? n.id : n.anime_id,
      name,
      slug: n.slug,
      year: n.year || null,
      season: cap(n.season) || null,
      media_format: fmtFormat(n.media_format || n.format || n.mediaFormat) || null,
      animesynonyms: syn,
      synonyms: syn
    };
    if (n.resources) out.resources = list(n.resources).map((r) => ({ link: r.link, site: fmtSite(r.site), external_id: r.external_id !== undefined ? r.external_id : r.externalId }));
    if (n.images) out.images = list(n.images).map((i) => ({ link: i.link, facet: fmtFacet(i.facet) }));
    if (n.animethemes) out.animethemes = list(n.animethemes).map(normTheme);
    return out;
  }

  function normSong(sg) {
    if (!sg) return null;
    let artists = list(sg.artists).map((a) => ({ name: a.name, slug: a.slug }));
    if (!artists.length) {
      artists = list(sg.performances).map((p) => (p && p.artist && p.artist.name ? { name: p.artist.name, slug: p.artist.slug, as: p.as } : null)).filter(Boolean);
    }
    const seen = new Set();
    artists = artists.filter((a) => (a.name && !seen.has(a.name) ? (seen.add(a.name), true) : false));
    return { title: sg.title, artists };
  }

  function normVideo(v) {
    return {
      link: v.link, basename: v.basename, resolution: v.resolution !== undefined && v.resolution !== null ? Number(v.resolution) : null,
      nc: !!v.nc, source: v.source, subbed: v.subbed, lyrics: v.lyrics, overlap: v.overlap, size: v.size, tags: v.tags,
      audio: v.audio ? { link: v.audio.link } : null
    };
  }
  function normEntry(e) {
    return { id: e.id !== undefined ? e.id : e.entry_id, version: e.version, episodes: e.episodes, nsfw: !!e.nsfw, spoiler: !!e.spoiler, videos: list(e.videos).map(normVideo) };
  }
  function normTheme(t) {
    if (!t) return t;
    const type = t.type !== undefined && t.type !== null ? String(t.type).toUpperCase() : '';
    const g = t.group;
    const out = {
      id: t.id !== undefined ? t.id : t.theme_id,
      type,
      sequence: t.sequence === undefined ? null : t.sequence,
      slug: t.slug || (type + (t.sequence || '')),
      group: g && typeof g === 'object' ? (g.name || g.slug || null) : (g || null),
      song: normSong(t.song),
      animethemeentries: list(t.animethemeentries).map(normEntry)
    };
    if (t.anime) out.anime = normAnime(t.anime);
    return out;
  }

  /* ------------------------------------------------------------------
   * Les demandes « à l'ancienne » que le site sait faire
   * ------------------------------------------------------------------ */
  const respond = (status, json) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => json });
  const lastPageUrl = (kind, total, size) => 'https://api.animethemes.moe/' + kind + '?page%5Bnumber%5D=' + Math.max(1, Math.ceil((total || 1) / Math.max(1, size || 1)));

  // Liste : { rows: [...], total } à partir d'un champ racine (pagination, nodes ou liste simple)
  async function runList(S, rf, argStr, selection, signal) {
    const T = S.types[rf.f.t];
    let body, rowsKey;
    if (T && T.f.data) { rowsKey = 'data'; body = 'data { ' + selection + ' }'; }
    else if (T && T.f.nodes) { rowsKey = 'nodes'; body = 'nodes { ' + selection + ' }'; }
    else { rowsKey = null; body = selection; }
    let pagSel = '';
    if (T) {
      const pk = Object.keys(T.f).find((k) => S.types[T.f[k].t] && S.types[T.f[k].t].f.total);
      if (pk) pagSel = pk + ' { total }';
    }
    const q = '{ ' + rf.name + argStr + ' { ' + body + ' ' + pagSel + ' } }';
    const data = await gql(q, signal);
    const root = data[rf.name];
    if (!root) return { rows: [], total: 0 };
    const rows = rowsKey ? list(root[rowsKey]) : list(root);
    let total = 0;
    if (T) { const pk = Object.keys(T.f).find((k) => S.types[T.f[k].t] && S.types[T.f[k].t].f.total); if (pk && root[pk]) total = Number(root[pk].total) || 0; }
    return { rows, total: total || rows.length, q };
  }

  async function request(path, params, signal) {
    params = params || {};
    const S = await ensureSchema(signal);
    const w = wants(params.include);
    const size = Number(params['page[size]']) || 15;
    const pageNo = Number(params['page[number]']) || 1;
    const noFirst = state.noFirst === true;
    const o = { noFirst };

    let m;
    /* /anime/{slug} */
    if ((m = /^\/anime\/([^/?]+)$/.exec(path))) {
      const slug = decodeURIComponent(m[1]);
      const rf = rootField(S, ['anime']);
      if (!rf) throw new Error('GraphQL : champ « anime » introuvable');
      const arg = rf.f.a.slug !== undefined ? '(slug: ' + js(slug) + ')' : '';
      const sel = build(S, rf.f.t, animeSpec(w, true), o);
      const data = await gql('{ ' + rf.name + arg + ' { ' + sel + ' } }', signal);
      const n = data[rf.name];
      if (!n) return respond(404, { message: 'Introuvable' });
      return respond(200, { anime: normAnime(n) });
    }

    /* /anime?q=…&page[size]=…  ou  /anime?filter[year]=… */
    if (path === '/anime') {
      let rf = rootField(S, ['animePagination', 'animes', 'animeAll']);
      let selection, argStr = '';
      if (rf) {
        selection = build(S, S.types[rf.f.t] && (S.types[rf.f.t].f.data ? S.types[rf.f.t].f.data.t : S.types[rf.f.t].f.nodes ? S.types[rf.f.t].f.nodes.t : rf.f.t), animeSpec(w, true), o);
        const parts = [];
        if (rf.f.a.first !== undefined) parts.push('first: ' + size);
        if (rf.f.a.page !== undefined) parts.push('page: ' + pageNo);
        if (params.q) {
          if (rf.f.a.search !== undefined) parts.push('search: ' + js(String(params.q)));
        }
        if (params['filter[year]']) { const fl = filterLit(S, rf, { year: Number(params['filter[year]']) }); if (fl) parts.push(fl); }
        argStr = parts.length ? '(' + parts.join(', ') + ')' : '';
        const r = await runList(S, rf, argStr, selection, signal);
        let rows = r.rows.map(normAnime);
        if (params['filter[year]']) rows = rows.filter((a) => !a.year || a.year === Number(params['filter[year]']));
        return respond(200, { anime: rows, links: { last: lastPageUrl('anime', r.total, size) }, meta: { total: r.total } });
      }
      // Dernier recours : le champ « search »
      const sf = rootField(S, ['search']);
      if (sf && params.q) {
        const ST = S.types[sf.f.t];
        const af = ST && ST.f.anime;
        if (af) {
          const sel = build(S, af.t, animeSpec(w, true), o);
          const parts = [];
          if (sf.f.a.search !== undefined) parts.push('search: ' + js(String(params.q)));
          if (sf.f.a.first !== undefined) parts.push('first: ' + size);
          const data = await gql('{ ' + sf.name + (parts.length ? '(' + parts.join(', ') + ')' : '') + ' { anime { ' + sel + ' } } }', signal);
          const rows = list(data[sf.name] && data[sf.name].anime).map(normAnime);
          return respond(200, { anime: rows, links: { last: lastPageUrl('anime', rows.length, size) }, meta: { total: rows.length } });
        }
      }
      throw new Error('GraphQL : aucune requête de liste d\'animes disponible');
    }

    /* /animetheme/{id} */
    if ((m = /^\/animetheme\/(\d+)$/.exec(path))) {
      const id = Number(m[1]);
      const rf = rootField(S, ['animetheme']);
      if (!rf) throw new Error('GraphQL : champ « animetheme » introuvable');
      const argName = rf.f.a.id !== undefined ? 'id' : rf.f.a.theme_id !== undefined ? 'theme_id' : null;
      if (!argName) throw new Error('GraphQL : « animetheme » sans argument id');
      const sel = build(S, rf.f.t, themeSpec(w, true), o);
      const data = await gql('{ ' + rf.name + '(' + argName + ': ' + id + ') { ' + sel + ' } }', signal);
      const n = data[rf.name];
      if (!n) return respond(404, { message: 'Introuvable' });
      return respond(200, { animetheme: normTheme(n) });
    }

    /* /animetheme?filter[type]=OP&page[size]=…&page[number]=… */
    if (path === '/animetheme') {
      const rf = rootField(S, ['animethemePagination', 'animethemes', 'animethemeAll']);
      if (!rf) throw new Error('GraphQL : liste d\'openings introuvable');
      const T = S.types[rf.f.t];
      const itemType = T && (T.f.data ? T.f.data.t : T.f.nodes ? T.f.nodes.t : rf.f.t);
      const sel = build(S, itemType, themeSpec(w, true), o);
      const parts = [];
      if (rf.f.a.first !== undefined) parts.push('first: ' + size);
      if (rf.f.a.page !== undefined) parts.push('page: ' + pageNo);
      if (params['filter[type]']) { const fl = filterLit(S, rf, { type: String(params['filter[type]']) }); if (fl) parts.push(fl); }
      const r = await runList(S, rf, parts.length ? '(' + parts.join(', ') + ')' : '', sel, signal);
      let rows = r.rows.map(normTheme);
      if (params['filter[type]']) rows = rows.filter((t) => t.type === String(params['filter[type]']).toUpperCase());
      return respond(200, { animethemes: rows, links: { last: lastPageUrl('animetheme', r.total, size) }, meta: { total: r.total } });
    }

    return null;
  }

  const supports = (path) => /^\/(anime|animetheme)(\/[^/?]+)?$/.test(path);

  async function safeRequest(path, params, signal) {
    try {
      return await request(path, params, signal);
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      // Une requête refusée par le schéma : on retente sans les arguments facultatifs (« first »)
      if (e && e.gqlErrors && !state.noFirst) {
        state.noFirst = true;
        try { return await request(path, params, signal); } catch (e2) { state.noFirst = false; throw e2; }
      }
      // Schéma périmé (le serveur a changé) : on le relit une fois
      if (e && e.gqlErrors && state.schema) {
        state.schema = null; store.del(SCHEMA_KEY);
        return request(path, params, signal);
      }
      throw e;
    }
  }

  /* ------------------------------------------------------------------
   * Diagnostic (gql-test.html)
   * ------------------------------------------------------------------ */
  async function diagnose(out) {
    const say = (m) => out(m);
    state.schema = null; store.del(SCHEMA_KEY);
    say('1. Connexion à GraphQL…');
    let S;
    try { S = await ensureSchema(); say('   OK, transport : ' + (state.transport ? state.transport.via + ' → ' + state.transport.ep : '?') + ' · ' + Object.keys(S.types).length + ' types lus'); }
    catch (e) { say('   ÉCHEC : ' + e.message); say('   Journal : ' + state.log.join(' / ')); return; }
    const Q = S.types[S.q];
    say('2. Requêtes disponibles : ' + Object.keys(Q.f).filter((n) => !n.startsWith('__')).join(', '));
    ['Anime', 'AnimeTheme', 'AnimeThemeEntry', 'Video', 'Audio', 'Song', 'Image', 'Artist', 'Performance'].forEach((n) => {
      const T = S.types[n];
      say('   ' + n + ' : ' + (T ? Object.keys(T.f).join(', ') : '(absent)'));
    });
    const tests = [
      ['Fiche d\'un anime par son nom interne', '/anime/shaman_king_2021', { include: 'animethemes.animethemeentries.videos.audio,animethemes.song.artists,animesynonyms,resources,images' }],
      ['Recherche « eminence »', '/anime', { q: 'eminence', 'page[size]': 5, include: 'animesynonyms' }],
      ['Openings (nombre total)', '/animetheme', { 'filter[type]': 'OP', 'page[size]': 1 }],
      ['Un opening au hasard', '/animetheme', { 'filter[type]': 'OP', 'page[size]': 1, 'page[number]': 123, include: 'anime,animethemeentries.videos.audio,song.artists' }]
    ];
    let n = 3;
    for (const [label, path, params] of tests) {
      say(n++ + '. ' + label + '…');
      try {
        const res = await safeRequest(path, params);
        const j = await res.json();
        if (j.anime && !Array.isArray(j.anime)) {
          const a = j.anime;
          const v = a.animethemes && a.animethemes[0] && a.animethemes[0].animethemeentries && a.animethemes[0].animethemeentries[0] && a.animethemes[0].animethemeentries[0].videos[0];
          say('   OK : ' + a.name + ' (' + a.year + ') · ' + (a.animethemes || []).length + ' openings/endings · audio : ' + (v && v.audio ? v.audio.link : '(aucun)') + ' · noms alternatifs : ' + (a.animesynonyms || []).length);
        } else if (Array.isArray(j.anime)) say('   OK : ' + j.anime.map((a) => a.name).join(' | ') + ' · total ' + (j.meta && j.meta.total));
        else if (Array.isArray(j.animethemes)) {
          const t = j.animethemes[0];
          say('   OK : ' + j.animethemes.length + ' résultat(s), total ' + (j.meta && j.meta.total) + (t ? ' · ' + t.slug + ' de ' + (t.anime && t.anime.name) + ' — ' + (t.song && t.song.title) : ''));
        } else say('   Réponse : ' + JSON.stringify(j).slice(0, 200));
      } catch (e) { say('   ÉCHEC : ' + e.message); }
    }
    say('Terminé.');
  }

  window.AT_GQL = {
    supports, request: safeRequest, diagnose, state,
    _setTransport(fn) { transportMock = fn; state.schema = null; state.transport = null; },
    _normalize: { normAnime, normTheme }
  };
})();
