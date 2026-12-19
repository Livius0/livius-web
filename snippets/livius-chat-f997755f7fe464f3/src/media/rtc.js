// Canale diretto WebRTC verso l'app (voce, video e gioco senza passare dal relay).
// Canale "veloce": senza ordine e senza ritrasmissioni, come i datagrammi.
const links = new Map();
const ICE = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }];

export async function rtc_offer(id, onmsg) {
  rtc_close(id);
  const pc = new RTCPeerConnection({ iceServers: ICE });
  const ch = pc.createDataChannel("livius", { ordered: false, maxRetransmits: 0 });
  ch.binaryType = "arraybuffer";
  const l = { pc, ch, open: false, rtt: 0, timer: 0 };
  links.set(id, l);
  ch.onopen = () => {
    l.open = true;
    l.timer = setInterval(async () => {
      try {
        const st = await pc.getStats();
        let pair = null;
        st.forEach((r) => { if (r.type === "transport" && r.selectedCandidatePairId) pair = st.get(r.selectedCandidatePairId); });
        if (!pair) st.forEach((r) => { if (r.type === "candidate-pair" && r.nominated && r.state === "succeeded") pair = r; });
        if (pair && pair.currentRoundTripTime !== undefined) l.rtt = Math.max(1, Math.round(pair.currentRoundTripTime * 1000));
      } catch (e) {}
    }, 2000);
  };
  ch.onclose = () => rtc_close(id);
  ch.onmessage = (e) => { if (e.data instanceof ArrayBuffer) onmsg(new Uint8Array(e.data)); };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed" || pc.connectionState === "closed") rtc_close(id);
  };
  await pc.setLocalDescription(await pc.createOffer());
  // Si aspetta di avere i candidati (al massimo 2,5 s): l'offerta va mandata intera.
  await new Promise((ok) => {
    if (pc.iceGatheringState === "complete") return ok();
    const t = setTimeout(ok, 2500);
    pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") { clearTimeout(t); ok(); } };
  });
  return pc.localDescription.sdp;
}

export async function rtc_answer(id, sdp) {
  const l = links.get(id);
  if (!l) return;
  try { await l.pc.setRemoteDescription({ type: "answer", sdp }); } catch (e) { rtc_close(id); }
}

// 0 = niente, 1 = in collegamento, 2 = aperto.
export function rtc_state(id) {
  const l = links.get(id);
  return !l ? 0 : l.open ? 2 : 1;
}

export function rtc_rtt(id) {
  const l = links.get(id);
  return l && l.open ? l.rtt : 0;
}

export function rtc_send(id, bytes) {
  const l = links.get(id);
  if (!l || !l.open || l.ch.readyState !== "open") return false;
  // Coda troppo lunga: meglio perdere il pacchetto che accumulare ritardo.
  if (l.ch.bufferedAmount > 1048576) return true;
  try { l.ch.send(bytes); return true; } catch (e) { return false; }
}

export function rtc_close(id) {
  const l = links.get(id);
  if (!l) return;
  links.delete(id);
  clearInterval(l.timer);
  try { l.ch.close(); } catch (e) {}
  try { l.pc.close(); } catch (e) {}
}
