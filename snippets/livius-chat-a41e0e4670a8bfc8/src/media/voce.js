// Voce nel browser: microfono -> Opus (WebCodecs) e Opus -> altoparlanti.
// Stessi pacchetti dell'app: Opus mono a 48 kHz, 20 ms per pacchetto.

const RATE = 48000;
const FRAME = 960;
const PREBUFFER = FRAME * 3;
const MAX_BUFFER = FRAME * 10;

let ctx = null;
let stream = null;
let encoder = null;
let micNode = null;
let outNode = null;
let muted = false;
let deaf = false;
let level = 0;
let acc = new Float32Array(0);
let ts = 0;
let hang = 0;
const peers = new Map();
// Volume scelto per ogni persona (1 se non c'è).
const volumi = new Map();
// Microfono su richiesta (piazza pubblica): si entra ad ascoltare, il microfono si apre quando lo
// si accende e si chiude poco dopo averlo spento.
let suRichiesta = false;
let bitrate = 28000;
let pacchetto = null;
let aprendo = false;
let spento = 0;
let errore = null;
// Suoni della soundboard da mescolare al microfono (li sentono tutti) e da sentire qui.
let effetto = new Float32Array(0);

// Sui telefoni (Chrome, Samsung Internet, Safari) l'audio parte solo dopo un tocco:
// a ogni tocco o clic si risvegliano i contesti audio sospesi.
function sveglia() {
  for (const c of [ctx, fx]) {
    if (c && c.state !== "running" && c.state !== "closed") c.resume().catch(() => {});
  }
}
for (const ev of ["pointerdown", "touchend", "keydown", "click"]) {
  document.addEventListener(ev, sveglia, { capture: true, passive: true });
}

function concat(a, b) {
  const c = new Float32Array(a.length + b.length);
  c.set(a, 0);
  c.set(b, a.length);
  return c;
}

// Microfono con le opzioni migliori; se il browser le rifiuta (alcuni rispondono "permesso negato"
// anche solo per le opzioni) si riprova con la richiesta più semplice.
async function apriMicrofono() {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
  } catch (e) {
    if (e && (e.name === "NotAllowedError" || e.name === "OverconstrainedError" || e.name === "TypeError")) {
      return await navigator.mediaDevices.getUserMedia({ audio: true });
    }
    throw e;
  }
}

// Il microfono, con il motivo in parole se non si può usare.
async function prendiMicrofono() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    throw new Error("il browser non dà accesso al microfono (serve una pagina https)");
  }
  try {
    return await apriMicrofono();
  } catch (e) {
    if (e && e.name === "NotFoundError") throw new Error("nessun microfono trovato");
    if (e && e.name === "NotReadableError") throw new Error("il microfono è usato da un'altra app");
    if (e && (e.name === "NotAllowedError" || e.name === "SecurityError")) {
      // Il sito ha il permesso ma il browser no: lo blocca Android, e il browser non lo chiede
      // nemmeno (succede con Samsung Internet).
      let stato = "";
      try { stato = (await navigator.permissions.query({ name: "microphone" })).state; } catch (_) {}
      const sistema = stato === "granted" || /system|sistema/i.test(e.message || "");
      const motivo = e.message ? ` (${e.message})` : "";
      throw new Error(sistema
        ? "Android non lascia usare il microfono al browser. Apri Impostazioni di Android, App, il tuo browser (es. Samsung Internet), Autorizzazioni, Microfono: Consenti. Poi ricarica la pagina" + motivo
        : "microfono bloccato. Consentilo per questo sito (lucchetto accanto all'indirizzo, Autorizzazioni) e ricarica la pagina" + motivo);
    }
    throw e;
  }
}

export async function voce_start(onPacket, ascolto) {
  suRichiesta = ascolto;
  pacchetto = onPacket;
  errore = null;
  if (typeof AudioEncoder === "undefined" || typeof AudioDecoder === "undefined") {
    throw new Error("Questo browser non supporta la voce (serve WebCodecs: Chrome, Edge, Firefox o Safari recenti)");
  }
  if (!suRichiesta) stream = await prendiMicrofono();
  // Alcuni telefoni non accettano 48 kHz fissi: si usa la frequenza del dispositivo e si
  // ricampiona qui (il codificatore Opus vuole 48 kHz).
  try { ctx = new AudioContext({ sampleRate: RATE, latencyHint: "interactive" }); } catch (_) { ctx = new AudioContext({ latencyHint: "interactive" }); }
  // Non si aspetta: sul telefono senza un tocco la promessa resterebbe ferma per sempre.
  if (ctx.state !== "running") ctx.resume().catch(() => {});
  if (stream) collegaMicrofono();
  collegaUscita();
}

function configura() {
  encoder.configure({ codec: "opus", sampleRate: RATE, numberOfChannels: 1, bitrate, opus: { frameDuration: 20000 } });
}

// Piazza pubblica: con tante persone vicine la voce si alleggerisce.
export function voce_bitrate(b) {
  if (b === bitrate) return;
  bitrate = b;
  if (encoder && encoder.state === "configured") configura();
}

// Microfono aperto (`stream`): dal suono ai pacchetti Opus.
function collegaMicrofono() {
  encoder = new AudioEncoder({
    output: (chunk) => {
      const b = new Uint8Array(chunk.byteLength);
      chunk.copyTo(b);
      if (pacchetto) pacchetto(b, level);
    },
    error: (e) => console.warn("[livius] voce, codifica:", e),
  });
  configura();

  // Microfono: blocchi da 20 ms al codificatore (solo quando si parla, con 300 ms di coda).
  const src = ctx.createMediaStreamSource(stream);
  micNode = ctx.createScriptProcessor(1024, 1, 1);
  const inRate = ctx.sampleRate;
  micNode.onaudioprocess = (e) => {
    acc = concat(acc, inRate === RATE ? e.inputBuffer.getChannelData(0) : ricampiona(e.inputBuffer.getChannelData(0), inRate, RATE));
    while (acc.length >= FRAME) {
      const frame = acc.slice(0, FRAME);
      acc = acc.slice(FRAME);
      if (muted) frame.fill(0);
      if (effetto.length > 0) {
        const n = Math.min(FRAME, effetto.length);
        for (let k = 0; k < n; k++) frame[k] = Math.max(-1, Math.min(1, frame[k] + effetto[k]));
        effetto = effetto.slice(n);
        hang = 15;
      }
      let sum = 0;
      for (let i = 0; i < FRAME; i++) sum += frame[i] * frame[i];
      const rms = Math.sqrt(sum / FRAME);
      level = Math.min(1, rms * 4);
      if (rms > 0.012) hang = 15;
      ts += 20000;
      if (hang <= 0 || encoder.state !== "configured") {
        continue;
      }
      hang--;
      const ad = new AudioData({ format: "f32", sampleRate: RATE, numberOfFrames: FRAME, numberOfChannels: 1, timestamp: ts, data: frame });
      encoder.encode(ad);
      ad.close();
    }
  };
  const silent = ctx.createGain();
  silent.gain.value = 0;
  src.connect(micNode);
  micNode.connect(silent);
  silent.connect(ctx.destination);
}

function spegniMicrofono() {
  try { micNode && micNode.disconnect(); } catch (_) {}
  try { encoder && encoder.state !== "closed" && encoder.close(); } catch (_) {}
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = encoder = micNode = null;
  acc = new Float32Array(0);
  level = 0;
}

// Microfono su richiesta: segue il tasto acceso/spento.
async function segui() {
  if (!suRichiesta || !ctx || aprendo) return;
  if (muted || deaf) {
    if (stream && !spento) {
      const mio = (spento = setTimeout(() => {
        if (spento === mio) { spento = 0; if (muted || deaf) spegniMicrofono(); }
      }, 4000));
    }
    return;
  }
  if (spento) { clearTimeout(spento); spento = 0; }
  if (stream) return;
  aprendo = true;
  const c = ctx;
  try {
    const s = await prendiMicrofono();
    // Usciti (o spento di nuovo) mentre il browser chiedeva il permesso.
    if (ctx !== c || muted || deaf) s.getTracks().forEach((t) => t.stop());
    else { stream = s; collegaMicrofono(); }
  } catch (e) {
    errore = (e && e.message) || "microfono non disponibile";
  }
  aprendo = false;
}

export function voce_errore() {
  const e = errore;
  errore = null;
  return e === null ? undefined : e;
}

function collegaUscita() {
  const inRate = ctx.sampleRate;
  // Uscita: mescola le code di tutti i peer (a 48 kHz; se il dispositivo va a un'altra
  // frequenza si ricampiona l'uscita).
  outNode = ctx.createScriptProcessor(1024, 0, 1);
  outNode.onaudioprocess = (e) => {
    const real = e.outputBuffer.getChannelData(0);
    const need = inRate === RATE ? real.length : Math.ceil(real.length * RATE / inRate);
    const out = inRate === RATE ? real : new Float32Array(need);
    real.fill(0);
    out.fill(0);
    if (deaf) return;
    for (const [chi, p] of peers) {
      const vol = volumi.has(chi) ? volumi.get(chi) : 1;
      if (!p.playing) {
        if (p.buf.length >= p.scorta) p.playing = true;
        else continue;
      }
      const n = Math.min(out.length, p.buf.length);
      for (let i = 0; i < n; i++) out[i] += p.buf[i] * vol;
      p.buf = p.buf.slice(n);
      if (p.buf.length === 0) p.playing = false;
    }
    for (let i = 0; i < out.length; i++) out[i] = Math.max(-1, Math.min(1, out[i]));
    if (out !== real) {
      const r = ricampiona(out, RATE, inRate);
      real.set(r.subarray(0, Math.min(r.length, real.length)));
    }
  };
  outNode.connect(ctx.destination);
}

// Ricampionatore lineare (voce: basta e avanza).
function ricampiona(x, from, to) {
  const n = Math.floor(x.length * to / from);
  const y = new Float32Array(n);
  const k = from / to;
  for (let i = 0; i < n; i++) {
    const p = i * k;
    const a = Math.floor(p);
    const f = p - a;
    y[i] = (x[a] || 0) * (1 - f) + (x[Math.min(a + 1, x.length - 1)] || 0) * f;
  }
  return y;
}

export function voce_stop() {
  spegniMicrofono();
  if (spento) { clearTimeout(spento); spento = 0; }
  suRichiesta = false;
  pacchetto = null;
  volumi.clear();
  try { outNode && outNode.disconnect(); } catch (_) {}
  for (const p of peers.values()) {
    try { p.dec.close(); } catch (_) {}
  }
  peers.clear();
  if (ctx) ctx.close();
  ctx = outNode = null;
}

export function voce_volume(peer, v) {
  volumi.set(peer, v);
}

// Non è più tra quelli che sentiamo: via il suo decodificatore.
export function voce_togli(peer) {
  const p = peers.get(peer);
  if (!p) return;
  try { p.dec.close(); } catch (_) {}
  peers.delete(peer);
}

export function voce_mute(m) {
  muted = m;
  segui();
}

export function voce_deaf(d) {
  deaf = d;
  segui();
}

export function voce_level() {
  return muted ? 0 : level;
}

export function voce_play(peer, seq, opus) {
  if (!ctx || deaf) return;
  let p = peers.get(peer);
  if (!p) {
    p = { buf: new Float32Array(0), playing: false, dec: null, scorta: PREBUFFER };
    p.dec = new AudioDecoder({
      output: (ad) => {
        const n = ad.numberOfFrames;
        const f = new Float32Array(n);
        ad.copyTo(f, { planeIndex: 0, format: "f32-planar" });
        ad.close();
        p.buf = concat(p.buf, f);
        if (p.buf.length > Math.max(MAX_BUFFER, p.scorta * 2.5)) p.buf = p.buf.slice(p.buf.length - p.scorta);
      },
      error: (e) => console.warn("[livius] voce, decodifica:", e),
    });
    p.dec.configure({ codec: "opus", sampleRate: RATE, numberOfChannels: 1 });
    peers.set(peer, p);
  }
  if (p.dec.state !== "configured") return;
  p.dec.decode(new EncodedAudioChunk({ type: "key", timestamp: seq * 20000, data: opus }));
}

// Voce che arriva a gruppi di `n` pacchetti: serve una scorta di due gruppi, sennò va a scatti.
export function voce_scorta(peer, n) {
  const p = peers.get(peer);
  if (p) p.scorta = Math.max(PREBUFFER, n * 2 * FRAME);
}

// Suoni dell'interfaccia (già sintetizzati in Rust, 48 kHz mono).
let fx = null;
export function suono_play(pcm) {
  try {
    if (!fx) fx = new AudioContext({ sampleRate: RATE });
    if (fx.state === "suspended") fx.resume();
    const b = fx.createBuffer(1, pcm.length, RATE);
    b.copyToChannel(new Float32Array(pcm), 0);
    const s = fx.createBufferSource();
    s.buffer = b;
    s.connect(fx.destination);
    s.start();
  } catch (e) {}
}

// Suoni d'ambiente in loop (uccellini, vento, traffico, musica del casinò): il volume scivola.
const amb = new Map();
// I file stanno accanto alla pagina (amb/) e si scaricano solo quando servono la prima volta.
export function ambiente_carica(id, file, vol) {
  try {
    if (!fx) fx = new AudioContext({ sampleRate: RATE });
    if (fx.state === "suspended") fx.resume();
    const g = fx.createGain();
    g.gain.value = 0;
    g.connect(fx.destination);
    const a = { g, file, vol, src: null, attesa: false, riprova: 0 };
    amb.set(id, a);
    scarica(a);
  } catch (e) {}
}
async function scarica(a) {
  a.attesa = true;
  try {
    const r = await fetch(new URL("amb/" + a.file, document.baseURI));
    if (!r.ok) throw new Error(a.file + ": " + r.status);
    const buf = await fx.decodeAudioData(await r.arrayBuffer());
    const s = fx.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    // L'mp3 ha un filo di silenzio all'inizio e alla fine: il loop salta quei pezzi.
    const d = buf.getChannelData(0);
    let i0 = 0, i1 = d.length - 1;
    while (i0 < d.length && Math.abs(d[i0]) < 1e-4) i0++;
    while (i1 > i0 && Math.abs(d[i1]) < 1e-4) i1--;
    if (i1 > i0) { s.loopStart = i0 / buf.sampleRate; s.loopEnd = (i1 + 1) / buf.sampleRate; }
    s.connect(a.g);
    s.start(0, s.loopStart || 0);
    a.src = s;
    a.g.gain.setTargetAtTime(a.vol, fx.currentTime, 0.25);
  } catch (e) {
    // Rete assente: si ritenta più tardi, quando il suono serve di nuovo.
    a.riprova = Date.now() + 15000;
    console.warn("[livius] ambiente:", e);
  }
  a.attesa = false;
}
export function ambiente_volume(id, vol) {
  const a = amb.get(id);
  if (!a || !fx) return;
  a.vol = vol;
  if (fx.state === "suspended" && vol > 0) fx.resume();
  if (!a.src) {
    if (vol > 0 && !a.attesa && Date.now() > a.riprova) scarica(a);
    return;
  }
  a.g.gain.setTargetAtTime(vol, fx.currentTime, 0.25);
}

// Loop dei veicoli (motore, motorino, sirena): PCM a 16 bit e 32 kHz, in loop; i giri cambiano la velocità.
const mot = new Map();
export function motore_loop(id, bytes, vol, pitch) {
  try {
    if (!fx) fx = new AudioContext({ sampleRate: RATE });
    if (fx.state === "suspended" && vol > 0) fx.resume();
    let m = mot.get(id);
    if (!m) {
      if (vol <= 0.0005) return;
      const n = bytes.length >> 1;
      const b = fx.createBuffer(1, n, 32000);
      const d = b.getChannelData(0);
      const v = new DataView(new Uint8Array(bytes).buffer);
      for (let i = 0; i < n; i++) d[i] = v.getInt16(i * 2, true) / 32768;
      const g = fx.createGain();
      g.gain.value = 0;
      g.connect(fx.destination);
      const s = fx.createBufferSource();
      s.buffer = b;
      s.loop = true;
      s.playbackRate.value = pitch;
      s.connect(g);
      s.start();
      m = { g, s };
      mot.set(id, m);
    }
    m.g.gain.setTargetAtTime(vol, fx.currentTime, 0.08);
    m.s.playbackRate.setTargetAtTime(pitch, fx.currentTime, 0.1);
  } catch (e) {}
}

// Suono della soundboard (file mp3/wav/ogg): decodificato dal browser.
export async function voce_effetto(file, vol) {
  if (!ctx) return;
  try {
    const buf = await ctx.decodeAudioData(new Uint8Array(file).buffer);
    const ch = buf.getChannelData(0);
    effetto = concat(effetto, ch.slice(0, RATE * 15));
    const me = peers.get("__io") || { buf: new Float32Array(0), playing: false, dec: { close() {}, state: "closed" } };
    // Copia per le nostre casse col volume della soundboard scelto da noi.
    const mine = ch.slice(0, RATE * 15);
    const v = typeof vol === "number" ? vol : 1;
    if (v !== 1) for (let i = 0; i < mine.length; i++) mine[i] *= v;
    me.buf = concat(me.buf, mine);
    peers.set("__io", me);
  } catch (e) { console.warn("[livius] suono:", e); }
}
