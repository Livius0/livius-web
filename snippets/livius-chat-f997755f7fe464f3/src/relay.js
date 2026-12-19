// Quanto ci mette un relay a rispondere da questo browser (ms; 99999 se non risponde).
// Due richieste: la prima apre la connessione (TLS), conta la seconda.
export async function relay_rtt(url) {
  try {
    await fetch(url, { mode: "no-cors", cache: "no-store" });
    const t = performance.now();
    await fetch(url, { mode: "no-cors", cache: "no-store" });
    return performance.now() - t;
  } catch (e) {
    return 99999;
  }
}
