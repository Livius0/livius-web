// Video nel browser: schermo e webcam codificati in H.264 (WebCodecs), stessi pacchetti
// dell'app (Annex B), e decodifica degli stream degli altri.

const CODEC = "avc1.640028";
// Telefono: si legge il video più piccolo (meno memoria e meno scatti).
const PHONE = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;
// Per codificare: si prova dal migliore. Firefox (OpenH264) sa fare solo il profilo Baseline.
// Su Firefox si parte direttamente dal Baseline: il profilo High dice di supportarlo ma poi
// fallisce ("The given encoding is not supported").
const FIREFOX = typeof navigator !== "undefined" && /firefox/i.test(navigator.userAgent);
const ENC_CODECS = FIREFOX
  ? ["avc1.42e01f", "avc1.42001f", "avc1.42e028", "avc1.4d0028", "avc1.640028"]
  : ["avc1.640028", "avc1.4d0028", "avc1.42e028", "avc1.42e01f", "avc1.42001f"];

// Ultima configurazione che il browser ha accettato: si riprova subito quella (ogni prova
// costa, e provarle tutte rendeva lento l'avvio di schermo e webcam).
let lastPick = null;
// Configurazioni che il browser dice di supportare ma poi falliscono (Firefox col profilo High):
// non si riprovano.
const badCfg = new Set();
const cfgKey = (c) => c.codec + (c.avc ? "/annexb" : "/avc") + "/" + (c.hardwareAcceleration || "min");
// Firefox e Safari non hanno MediaStreamTrackProcessor: lì cambiare il bitrate al volo
// non è affidabile, si ricrea l'encoder.
const LIVE_RECONFIG = typeof MediaStreamTrackProcessor !== "undefined";

async function pickConfig(w, h, fps, kbps) {
  if (lastPick && !badCfg.has(cfgKey(lastPick.cfg))) {
    const cfg = { ...lastPick.cfg, width: w, height: h, bitrate: kbps * 1000, framerate: fps };
    try {
      const r = await VideoEncoder.isConfigSupported(cfg);
      if (r && r.supported) return { cfg, annexb: lastPick.annexb, fmt: lastPick.fmt };
    } catch (_) {}
  }
  const found = await searchConfig(w, h, fps, kbps);
  if (found) lastPick = found;
  return found;
}

// Immagine da codificare. Alcuni browser (Firefox con FFmpeg o VA-API) non accettano le
// immagini RGB del canvas: lì si converte in YUV 4:2:0, I420 o NV12 (quello delle schede video).
function makeFrame(canvas, g, w, h, ts, fmt) {
  if (!fmt) return new VideoFrame(canvas, { timestamp: ts });
  const px = g.getImageData(0, 0, w, h).data;
  const cw = w >> 1, ch = h >> 1;
  const buf = new Uint8Array(w * h + 2 * cw * ch);
  const U = w * h, V = U + cw * ch;
  for (let y = 0; y < h; y++) {
    let i = y * w * 4, o = y * w;
    for (let x = 0; x < w; x++, i += 4) {
      buf[o + x] = (66 * px[i] + 129 * px[i + 1] + 25 * px[i + 2] + 4224) >> 8;
    }
  }
  const nv12 = fmt === "NV12";
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const i = (y * 2 * w + x * 2) * 4;
      const r = px[i], gg = px[i + 1], b = px[i + 2];
      const u = (-38 * r - 74 * gg + 112 * b + 32896) >> 8;
      const v = (112 * r - 94 * gg - 18 * b + 32896) >> 8;
      if (nv12) {
        buf[U + (y * cw + x) * 2] = u;
        buf[U + (y * cw + x) * 2 + 1] = v;
      } else {
        buf[U + y * cw + x] = u;
        buf[V + y * cw + x] = v;
      }
    }
  }
  return new VideoFrame(buf, { format: nv12 ? "NV12" : "I420", codedWidth: w, codedHeight: h, timestamp: ts });
}

// Prova vera: si codifica un fotogramma. Firefox dice "supportato" a configurazioni che poi
// falliscono, quindi non basta isConfigSupported.
async function probe(cfg, fmt) {
  const w = cfg.width, h = cfg.height;
  const canvas = new OffscreenCanvas(w, h);
  const g = canvas.getContext("2d", { willReadFrequently: true });
  g.fillStyle = "#336";
  g.fillRect(0, 0, w, h);
  let got = false, failed = false;
  const enc = new VideoEncoder({ output: () => { got = true; }, error: () => { failed = true; } });
  try {
    enc.configure(cfg);
    const f = makeFrame(canvas, g, w, h, 0, fmt);
    enc.encode(f, { keyFrame: true });
    f.close();
    await Promise.race([enc.flush().catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
  } catch (_) {
    failed = true;
  }
  try { enc.close(); } catch (_) {}
  return got && !failed;
}

async function searchConfig(w, h, fps, kbps) {
  for (const codec of ENC_CODECS) {
    for (const annexb of [true, false]) {
      // Prima la configurazione completa, poi quella minima (alcuni browser rifiutano le opzioni).
      // Firefox su Linux spesso sa codificare H.264 solo con la scheda video (VA-API).
      for (const hw of FIREFOX ? ["prefer-hardware", "no-preference", null] : ["no-preference", "prefer-software", null]) {
        const cfg = { codec, width: w, height: h, bitrate: kbps * 1000, framerate: fps };
        if (hw) {
          cfg.latencyMode = "realtime";
          cfg.hardwareAcceleration = hw;
        }
        if (annexb) cfg.avc = { format: "annexb" };
        if (badCfg.has(cfgKey(cfg))) continue;
        let ok = false;
        try {
          const r = await VideoEncoder.isConfigSupported(cfg);
          ok = r && r.supported;
        } catch (_) {}
        if (!ok) continue;
        for (const fmt of [null, "I420", "NV12"]) {
          if (await probe(cfg, fmt)) return { cfg, annexb, fmt };
        }
        badCfg.add(cfgKey(cfg));
      }
    }
  }
  return null;
}

// Il pacchetto è già Annex B (inizia con 00 00 01 o 00 00 00 01)? Alcuni browser ignorano
// il formato chiesto, quindi si guarda il contenuto.
function isAnnexB(b) {
  return b.length > 4 && b[0] === 0 && b[1] === 0 && (b[2] === 1 || (b[2] === 0 && b[3] === 1));
}

// Da avc (lunghezze di 4 byte) ad Annex B; sui fotogrammi chiave mette davanti SPS e PPS.
function toAnnexB(b, desc, key) {
  const out = [];
  const start = [0, 0, 0, 1];
  if (key && desc) {
    const d = new Uint8Array(desc);
    let i = 5;
    const nsps = d[i++] & 31;
    for (let k = 0; k < nsps && i + 2 <= d.length; k++) {
      const n = (d[i] << 8) | d[i + 1]; i += 2;
      out.push(...start, ...d.subarray(i, i + n)); i += n;
    }
    const npps = d[i++];
    for (let k = 0; k < npps && i + 2 <= d.length; k++) {
      const n = (d[i] << 8) | d[i + 1]; i += 2;
      out.push(...start, ...d.subarray(i, i + n)); i += n;
    }
  }
  const head = new Uint8Array(out);
  const parts = [head];
  let len = head.length;
  for (let i = 0; i + 4 <= b.length; ) {
    const n = (b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3];
    i += 4;
    if (n <= 0 || i + n > b.length) break;
    parts.push(new Uint8Array(start), b.subarray(i, i + n));
    len += 4 + n;
    i += n;
  }
  const r = new Uint8Array(len);
  let o = 0;
  for (const p of parts) { r.set(p, o); o += p.length; }
  return r;
}
const src = [null, null]; // 0 schermo, 1 webcam
const dec = new Map();

function size(w, h, max) {
  const k = Math.min(1, max / Math.max(w, h));
  return [Math.round((w * k) / 2) * 2, Math.round((h * k) / 2) * 2];
}

// Avvia la condivisione (0 schermo, 1 webcam). onPacket(dati, key, w, h).
// ---------------------------------------------------------------- codifica via WebRTC
// Alcuni browser (Firefox) non sanno codificare H.264 con WebCodecs, ma lo sanno fare dentro
// WebRTC (come per Teams). Si apre una connessione WebRTC della pagina con sé stessa, il
// browser comprime il video e un "transform" prende i fotogrammi H.264 già pronti, che poi
// partono col sistema di sempre. Chi guarda non vede differenze.
const RTC_OK = typeof RTCPeerConnection !== "undefined" && typeof RTCRtpScriptTransform !== "undefined";
const RTC_WORKER = `
let tr = null;
onrtctransform = (e) => {
  tr = e.transformer;
  tr.readable.pipeThrough(new TransformStream({
    transform(f, ctl) {
      if (f.data && f.data.byteLength) {
        const copy = f.data.slice(0);
        postMessage({ data: copy, key: f.type === "key" }, [copy]);
      }
      ctl.enqueue(f);
    },
  })).pipeTo(tr.writable).catch(() => {});
};
onmessage = (m) => {
  if (m.data !== "key" || !tr) return;
  if (tr.generateKeyFrame) tr.generateKeyFrame().catch(() => postMessage({ nokey: true }));
  else postMessage({ nokey: true });
};
`;

async function rtcStart(s, track, maxSide, fps, kbps, onPacket) {
  const set = track.getSettings();
  const tw = set.width || 1280, th = set.height || 720;
  const scale = Math.max(1, Math.max(tw, th) / maxSide);
  s.w = Math.round(tw / scale / 2) * 2;
  s.h = Math.round(th / scale / 2) * 2;
  const worker = new Worker(URL.createObjectURL(new Blob([RTC_WORKER], { type: "text/javascript" })));
  const a = new RTCPeerConnection(), b = new RTCPeerConnection();
  a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate).catch(() => {});
  b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate).catch(() => {});
  const tx = a.addTransceiver(track, { direction: "sendonly", sendEncodings: [{ maxBitrate: kbps * 1000, maxFramerate: fps, scaleResolutionDownBy: scale }] });
  // Solo H.264 (lo leggono tutti: app per PC, Android e browser).
  try {
    const caps = RTCRtpSender.getCapabilities("video").codecs.filter((c) => /h264/i.test(c.mimeType));
    const pm1 = caps.filter((c) => /packetization-mode=1/.test(c.sdpFmtpLine || ""));
    if (caps.length) tx.setCodecPreferences(pm1.length ? pm1 : caps);
  } catch (_) {}
  tx.sender.transform = new RTCRtpScriptTransform(worker, { side: "send" });
  worker.onmessage = (m) => {
    if (s.stopped) return;
    if (m.data.nokey) return rtcForceKey(s);
    let buf = new Uint8Array(m.data.data);
    if (!isAnnexB(buf)) return; // WebRTC dà sempre Annex B per H.264; altro (VP8) non si manda
    s.frames++;
    if (!s.sentOne) {
      s.sentOne = true;
      console.info("[livius] video, codifica via WebRTC, primo pacchetto:", buf.length, "byte");
    }
    onPacket(buf, !!m.data.key, s.w, s.h);
  };
  b.ontrack = () => {}; // quello che arriva dall'altra parte non serve
  const offer = await a.createOffer();
  if (!/H264/i.test(offer.sdp)) throw new Error("questo browser non sa codificare il video H.264");
  await a.setLocalDescription(offer);
  await b.setRemoteDescription(offer);
  const answer = await b.createAnswer();
  await b.setLocalDescription(answer);
  await a.setRemoteDescription(answer);
  s.rtc = { a, b, worker, sender: tx.sender, scale };
  s.cfg = null;
  // Fotogramma chiave ogni 3 secondi (per chi entra a metà) e su richiesta.
  s.timer = setInterval(() => { if (s.key || ++s.keyTick % 3 === 0) { s.key = false; worker.postMessage("key"); } }, 1000);
  s.keyTick = 0;
  console.info("[livius] video, codifica: H.264 via WebRTC");
}

// Il browser non sa chiedere un fotogramma chiave dal transform (Chrome): si spegne e si
// riaccende l'invio, e l'encoder riparte da un fotogramma chiave.
async function rtcForceKey(s) {
  const now = performance.now();
  if (s.rtc.forcedAt && now - s.rtc.forcedAt < 1500) return;
  s.rtc.forcedAt = now;
  try {
    const p = s.rtc.sender.getParameters();
    p.encodings[0].active = false;
    await s.rtc.sender.setParameters(p);
    const q = s.rtc.sender.getParameters();
    q.encodings[0].active = true;
    await s.rtc.sender.setParameters(q);
  } catch (_) {}
}

function rtcBitrate(s, kbps) {
  try {
    const p = s.rtc.sender.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = kbps * 1000;
    s.rtc.sender.setParameters(p).catch(() => {});
  } catch (_) {}
}

function rtcStop(s) {
  try { s.rtc.a.close(); s.rtc.b.close(); } catch (_) {}
  try { s.rtc.worker.terminate(); } catch (_) {}
}

export async function video_start(kind, maxSide, fps, kbps, onPacket) {
  video_stop(kind);
  // WebCodecs se sa codificare H.264, altrimenti WebRTC (Firefox).
  const wc = typeof VideoEncoder !== "undefined" && !FIREFOX && (await pickConfig(1280, 720, fps, kbps));
  const useRtc = !wc && RTC_OK;
  if (!wc && !useRtc) throw new Error("questo browser non sa codificare il video H.264");
  if (kind === 0 && !(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia)) {
    throw new Error("questo browser non può condividere lo schermo (sul telefono usa l'app Android)");
  }
  let stream;
  try {
    stream = kind === 0
      // Con l'audio: Chrome ed Edge chiedono "Condividi anche l'audio della scheda" (o di tutto
      // il sistema su Windows). Firefox e Safari danno solo il video.
      ? await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: fps }, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, systemAudio: "include", suppressLocalAudioPlayback: false })
      : await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720, frameRate: fps }, audio: false });
  } catch (e) {
    if (e && (e.name === "NotAllowedError" || e.name === "SecurityError")) {
      throw new Error(kind === 0 ? "condivisione annullata" : "fotocamera bloccata. Consentila per questo sito (lucchetto accanto all'indirizzo) e, sul telefono, anche al browser nelle impostazioni di Android");
    }
    if (e && e.name === "NotFoundError") throw new Error("nessuna fotocamera trovata");
    if (e && e.name === "NotReadableError") throw new Error("la fotocamera è usata da un'altra app");
    throw e;
  }
  const track = stream.getVideoTracks()[0];
  const el = document.createElement("video");
  el.muted = true;
  el.playsInline = true;
  el.srcObject = stream;
  await el.play();
  const s = { stream, el, track, enc: null, w: 0, h: 0, timer: null, key: true, frames: 0, stopped: false, fps };
  src[kind] = s;
  if (kind === 0 && stream.getAudioTracks().length > 0) {
    try { tabAudioStart(s, stream, onPacket); } catch (e) { console.warn("[livius] audio della scheda:", e); }
  }
  track.onended = () => { if (s.track === track) video_stop(kind); };
  if (useRtc) {
    try {
      await rtcStart(s, track, maxSide, fps, kbps, onPacket);
    } catch (e) {
      video_stop(kind);
      throw e;
    }
    return;
  }
  const canvas = new OffscreenCanvas(2, 2);
  const g = canvas.getContext("2d", { willReadFrequently: true });
  s.canvas = canvas;
  const t0 = performance.now();
  function ensureEncoder(w, h) {
    if (!s.failed && !s.choosing && (!s.enc || w !== s.w || h !== s.h)) {
      try { s.enc && s.enc.close(); } catch (_) {}
      s.w = w; s.h = h;
      canvas.width = w; canvas.height = h;
      s.enc = null;
      s.choosing = true;
      pickConfig(w, h, fps, s.kbps || kbps).then((pick) => {
        s.choosing = false;
        if (s.stopped) return;
        if (!pick) {
          console.warn("[livius] video: questo browser non sa codificare H.264");
          s.failed = true;
          video_stop(kind);
          return;
        }
        console.info("[livius] video, codifica:", pick.cfg.codec, pick.annexb ? "annexb" : "avc", pick.fmt || "RGB", pick.cfg.hardwareAcceleration || "minima");
        s.fmt = pick.fmt || null;
        let desc = null;
        let made = 0;
        const born = performance.now();
        const enc = new VideoEncoder({
          output: (chunk, meta) => {
            made++;
            if (meta && meta.decoderConfig && meta.decoderConfig.description) desc = meta.decoderConfig.description;
            let b = new Uint8Array(chunk.byteLength);
            chunk.copyTo(b);
            const key = chunk.type === "key";
            if (!isAnnexB(b)) b = toAnnexB(b, desc, key);
            if (!s.sentOne) {
              s.sentOne = true;
              console.info("[livius] video, primo pacchetto:", b.length, "byte", key ? "(chiave)" : "");
            }
            onPacket(b, key, s.w, s.h);
          },
          error: (e) => {
            console.warn("[livius] video, codifica:", e);
            // Se fallisce subito (pochi fotogrammi o pochi secondi), questa configurazione non va:
            // la prossima volta un'altra.
            if (made < 30 || performance.now() - born < 5000) {
              badCfg.add(cfgKey(pick.cfg));
              lastPick = null;
            }
            s.enc = null;
            s.w = 0;
          },
        });
        enc.configure(pick.cfg);
        s.cfg = pick.cfg;
        s.enc = enc;
        s.key = true;
      });
    }
  }
  // Con MediaStreamTrackProcessor (Chrome, Edge) i fotogrammi arrivano dal flusso stesso, anche
  // quando la scheda è in secondo piano (i timer lì rallentano a uno al secondo e il video si ferma).
  if (typeof MediaStreamTrackProcessor !== "undefined") {
    let last = 0;
    // Schermo fermo (nessun fotogramma nuovo): se qualcuno chiede un fotogramma chiave
    // si ricodifica l'ultima immagine, così chi entra a guardare la vede subito.
    s.timer = setInterval(() => {
      if (s.stopped || !s.key || !s.enc || s.enc.state !== "configured" || performance.now() - last < 400) return;
      const f = makeFrame(canvas, g, s.w, s.h, Math.round((performance.now() - t0) * 1000), s.fmt);
      s.key = false;
      s.frames++;
      s.enc.encode(f, { keyFrame: true });
      f.close();
    }, 500);
    // Legge i fotogrammi di una traccia finché è quella in uso (cambiando fotocamera si riparte).
    s.pump = async (tr) => {
      const reader = new MediaStreamTrackProcessor({ track: tr }).readable.getReader();
      s.reader = reader;
      while (!s.stopped && s.track === tr) {
        let r;
        try { r = await reader.read(); } catch (_) { break; }
        if (r.done) break;
        const frame = r.value;
        try {
          const now = performance.now();
          if (now - last < 1000 / fps - 2) continue;
          const [w, h] = size(frame.displayWidth, frame.displayHeight, maxSide);
          ensureEncoder(w, h);
          if (s.enc && s.enc.state === "configured" && s.enc.encodeQueueSize < 3) {
            last = now;
            g.drawImage(frame, 0, 0, s.w, s.h);
            const f = makeFrame(canvas, g, s.w, s.h, Math.round((now - t0) * 1000), s.fmt);
            const key = s.key || s.frames % (fps * 3) === 0;
            s.key = false;
            s.frames++;
            s.enc.encode(f, { keyFrame: key });
            f.close();
          }
        } finally {
          frame.close();
        }
      }
    };
    s.pump(track);
    return;
  }
  const tick = () => {
    if (s.stopped) return;
    const vw = el.videoWidth, vh = el.videoHeight;
    if (vw && vh) {
      const [w, h] = size(vw, vh, maxSide);
      ensureEncoder(w, h);
      if (s.enc && s.enc.state === "configured" && s.enc.encodeQueueSize < 3) {
        g.drawImage(el, 0, 0, s.w, s.h);
        const f = makeFrame(canvas, g, s.w, s.h, Math.round((performance.now() - t0) * 1000), s.fmt);
        const key = s.key || s.frames % (fps * 3) === 0;
        s.key = false;
        s.frames++;
        s.enc.encode(f, { keyFrame: key });
        f.close();
      }
    }
    s.timer = setTimeout(tick, 1000 / fps);
  };
  tick();
}

// Audio della scheda (o del sistema) condiviso insieme allo schermo: Opus stereo a 48 kHz in
// pacchetti da 20 ms, come l'audio del PC dell'app. Esce dallo stesso callback del video con
// w = 65535 (segno dell'audio) e h = livello 0-255.
function tabAudioStart(s, stream, onPacket) {
  if (typeof AudioEncoder === "undefined") return;
  const RATE = 48000, FRAME = 960;
  let actx;
  try { actx = new AudioContext({ sampleRate: RATE }); } catch (_) { return; }
  if (actx.sampleRate !== RATE) { actx.close(); return; }
  let level = 0;
  const enc = new AudioEncoder({
    output: (chunk) => {
      const b = new Uint8Array(chunk.byteLength);
      chunk.copyTo(b);
      onPacket(b, false, 65535, Math.round(level * 255));
    },
    error: (e) => console.warn("[livius] audio della scheda, codifica:", e),
  });
  enc.configure({ codec: "opus", sampleRate: RATE, numberOfChannels: 2, bitrate: 96000, opus: { frameDuration: 20000 } });
  const srcNode = actx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
  const node = actx.createScriptProcessor(2048, 2, 2);
  let accL = new Float32Array(0), accR = new Float32Array(0), ts = 0, quiet = 0;
  const cat = (a, b) => { const c = new Float32Array(a.length + b.length); c.set(a); c.set(b, a.length); return c; };
  node.onaudioprocess = (e) => {
    const inp = e.inputBuffer;
    const l = inp.getChannelData(0), r = inp.numberOfChannels > 1 ? inp.getChannelData(1) : l;
    accL = cat(accL, l); accR = cat(accR, r);
    while (accL.length >= FRAME) {
      const fl = accL.slice(0, FRAME), fr = accR.slice(0, FRAME);
      accL = accL.slice(FRAME); accR = accR.slice(FRAME);
      let sum = 0, peak = 0;
      for (let i = 0; i < FRAME; i++) { sum += fl[i] * fl[i] + fr[i] * fr[i]; peak = Math.max(peak, Math.abs(fl[i]), Math.abs(fr[i])); }
      level = Math.min(1, Math.sqrt(sum / (2 * FRAME)) * 4);
      ts += 20000;
      // Silenzio prolungato: non si occupa banda.
      quiet = peak < 0.0003 ? quiet + 1 : 0;
      if (quiet > 25 || enc.state !== "configured") continue;
      const planar = new Float32Array(FRAME * 2);
      planar.set(fl, 0); planar.set(fr, FRAME);
      const ad = new AudioData({ format: "f32-planar", sampleRate: RATE, numberOfFrames: FRAME, numberOfChannels: 2, timestamp: ts, data: planar });
      enc.encode(ad);
      ad.close();
    }
  };
  // Il nodo deve essere collegato all'uscita per girare: volume zero (la scheda si sente già).
  const mute = actx.createGain();
  mute.gain.value = 0;
  srcNode.connect(node); node.connect(mute); mute.connect(actx.destination);
  if (actx.state !== "running") actx.resume().catch(() => {});
  s.tabAudio = { actx, enc, node, srcNode };
}

function tabAudioStop(s) {
  const a = s.tabAudio;
  if (!a) return;
  s.tabAudio = null;
  try { a.node.onaudioprocess = null; a.srcNode.disconnect(); a.node.disconnect(); } catch (_) {}
  try { a.enc.close(); } catch (_) {}
  try { a.actx.close(); } catch (_) {}
}

export function video_stop(kind) {
  const s = src[kind];
  if (!s) return;
  tabAudioStop(s);
  s.stopped = true;
  clearTimeout(s.timer);
  clearInterval(s.timer);
  try { s.reader && s.reader.cancel(); } catch (_) {}
  try { s.enc && s.enc.close(); } catch (_) {}
  if (s.rtc) rtcStop(s);
  s.stream.getTracks().forEach((t) => t.stop());
  src[kind] = null;
}

// Anteprima piccola di quello che si sta mandando: [w, h, rgba] o null se non c'è niente di nuovo.
let prevCanvas = null, prevG = null;
export function video_preview_take(kind) {
  const s = src[kind];
  if (!s || !s.w || !s.frames) return null;
  const from = s.rtc ? s.el : s.canvas;
  if (!from) return null;
  const now = performance.now();
  if ((s.prevAt && now - s.prevAt < 66) || s.prevFrame === s.frames) return null;
  s.prevAt = now;
  s.prevFrame = s.frames;
  const k = Math.min(1, 480 / s.w);
  const w = Math.max(2, Math.round((s.w * k) / 2) * 2), h = Math.max(2, Math.round((s.h * k) / 2) * 2);
  if (!prevCanvas) {
    prevCanvas = new OffscreenCanvas(w, h);
    prevG = prevCanvas.getContext("2d", { willReadFrequently: true });
  }
  if (prevCanvas.width !== w || prevCanvas.height !== h) { prevCanvas.width = w; prevCanvas.height = h; }
  prevG.drawImage(from, 0, 0, w, h);
  return [w, h, new Uint8Array(prevG.getImageData(0, 0, w, h).data.buffer)];
}

// Passa alla fotocamera successiva (sul telefono: frontale / posteriore). Ritorna il nome.
export async function video_switch_camera() {
  const s = src[1];
  if (!s) throw new Error("la webcam è spenta");
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
  const cur = s.track.getSettings().deviceId;
  let next;
  if (devs.length > 1) {
    const i = devs.findIndex((d) => d.deviceId === cur);
    next = { deviceId: { exact: devs[(i + 1) % devs.length].deviceId } };
  } else {
    // Alcuni telefoni elencano una sola fotocamera: si prova a cambiare lato.
    const facing = s.track.getSettings().facingMode === "environment" ? "user" : "environment";
    next = { facingMode: { exact: facing } };
  }
  // Su molti telefoni non si possono tenere aperte due fotocamere: prima si chiude quella vecchia.
  const old = s.stream;
  old.getTracks().forEach((t) => t.stop());
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { ...next, width: 1280, height: 720, frameRate: s.fps }, audio: false });
  } catch (e) {
    stream = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720, frameRate: s.fps }, audio: false });
  }
  const track = stream.getVideoTracks()[0];
  s.stream = stream;
  s.track = track;
  track.onended = () => { if (s.track === track) video_stop(1); };
  try { s.reader && s.reader.cancel(); } catch (_) {}
  s.el.srcObject = stream;
  try { await s.el.play(); } catch (_) {}
  if (s.rtc) await s.rtc.sender.replaceTrack(track);
  s.key = true;
  if (s.pump) s.pump(track);
  return track.label || "";
}

export function video_active(kind) {
  return !!src[kind];
}

// Nuovo bitrate (qualità automatica dai resoconti di chi guarda), senza ricreare l'encoder.
export function video_bitrate(kind, kbps) {
  const s = src[kind];
  if (!s) return;
  s.kbps = kbps;
  if (s.rtc) return rtcBitrate(s, kbps);
  if (!LIVE_RECONFIG) {
    // Si ricrea l'encoder col nuovo bitrate al prossimo fotogramma (riparte da un fotogramma chiave).
    try { s.enc && s.enc.close(); } catch (_) {}
    s.enc = null;
    s.w = 0;
    return;
  }
  if (s.enc && s.enc.state === "configured" && s.cfg) {
    try {
      s.cfg = { ...s.cfg, bitrate: kbps * 1000 };
      s.enc.configure(s.cfg);
    } catch (e) {
      console.warn("[livius] video, bitrate:", e);
    }
  }
}

export function video_key(kind) {
  if (src[kind]) src[kind].key = true;
}

// Visione di uno stream: i pacchetti entrano, l'ultimo fotogramma si legge in RGBA.
// `direct`: il fotogramma decodificato resta nella scheda video (lo disegna WebGL con
// video_watch_frame), niente copia in RGBA: serve per lo schermo a 1080p 60.
export function video_watch_start(id, direct) {
  video_watch_stop(id);
  const d = { frame: null, err: false, canvas: new OffscreenCanvas(2, 2), dec: null, fresh: false, direct: !!direct, vf: null };
  d.g = d.canvas.getContext("2d", { willReadFrequently: true });
  d.dec = new VideoDecoder({
    output: (f) => {
      if (d.direct) {
        if (d.vf) { try { d.vf.close(); } catch (_) {} }
        d.vf = f;
        d.fresh = true;
        return;
      }
      // Si legge in RGBA a ogni fotogramma: oltre 1280 di lato è troppa memoria per il browser.
      const [w, h] = size(f.displayWidth, f.displayHeight, PHONE ? 960 : 1280);
      if (d.canvas.width !== w || d.canvas.height !== h) { d.canvas.width = w; d.canvas.height = h; }
      d.g.drawImage(f, 0, 0, w, h);
      f.close();
      d.fresh = true;
    },
    error: (e) => { d.err = true; console.warn("[livius] video, decodifica:", e); },
  });
  d.dec.configure({ codec: CODEC, optimizeForLatency: true });
  dec.set(id, d);
}

export function video_watch_push(id, data, key, ts) {
  const d = dec.get(id);
  if (!d) return false;
  if (d.err || d.dec.state !== "configured") {
    if (!key) return false;
    try { d.dec.close(); } catch (_) {}
    video_watch_start(id, d.direct);
    return video_watch_push(id, data, key, ts);
  }
  // Decoder indietro: si salta al prossimo fotogramma chiave invece di accumulare.
  if (key) d.waitKey = false;
  if (d.waitKey) return true;
  if (!key && d.dec.decodeQueueSize > 6) { d.waitKey = true; return false; }
  try {
    d.dec.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: ts, data }));
  } catch (e) { d.err = true; return false; }
  return true;
}

// [w, h, rgba] dell'ultimo fotogramma nuovo, oppure null.
export function video_watch_take(id) {
  const d = dec.get(id);
  if (!d || !d.fresh) return null;
  const now = performance.now();
  if (d.lastTake && now - d.lastTake < 33) return null;
  d.lastTake = now;
  d.fresh = false;
  const w = d.canvas.width, h = d.canvas.height;
  const img = d.g.getImageData(0, 0, w, h);
  return [w, h, new Uint8Array(img.data.buffer)];
}

// Schermo (direct): [w, h] se c'è un fotogramma nuovo, sennò null.
export function video_watch_info(id) {
  const d = dec.get(id);
  // WebGL non ha potuto disegnarlo: si torna ai pixel in RGBA ([w, h, rgba]).
  if (d && !d.direct) return video_watch_take(id);
  if (!d || !d.fresh || !d.vf) return null;
  d.fresh = false;
  return [d.vf.displayWidth, d.vf.displayHeight];
}

// Carica il fotogramma nella texture legata adesso nel contesto WebGL della pagina (lo stesso
// dell'interfaccia): una copia dentro la scheda video, niente pixel nel processore.
let glCtx = null;
export function video_watch_upload(id) {
  const d = dec.get(id);
  if (!d || !d.vf) return false;
  if (!glCtx) {
    const c = document.getElementById("livius");
    glCtx = c && c.getContext("webgl2");
  }
  if (!glCtx) {
    d.direct = false;
    try { d.vf.close(); } catch (_) {}
    d.vf = null;
    return false;
  }
  try {
    glCtx.texImage2D(glCtx.TEXTURE_2D, 0, glCtx.RGBA, glCtx.RGBA, glCtx.UNSIGNED_BYTE, d.vf);
    return true;
  } catch (e) {
    console.warn("[livius] video, caricamento:", e);
    d.direct = false;
    try { d.vf.close(); } catch (_) {}
    d.vf = null;
    return false;
  }
}

export function video_watch_error(id) {
  const d = dec.get(id);
  return !!(d && d.err);
}

export function video_watch_stop(id) {
  const d = dec.get(id);
  if (d) {
    try { d.dec.close(); } catch (_) {}
    if (d.vf) { try { d.vf.close(); } catch (_) {} }
  }
  dec.delete(id);
}
