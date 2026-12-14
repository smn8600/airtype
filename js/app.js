(function () {
  "use strict";

  const modem = globalThis.AirtypeModem;
  const info = modem.describe();

  const txArea = document.getElementById("tx");
  const rxArea = document.getElementById("rx");
  const txLamp = document.getElementById("tx-lamp");
  const txState = document.getElementById("tx-state");
  const queueLabel = document.getElementById("queue");
  const volume = document.getElementById("volume");
  const listenBtn = document.getElementById("listen");
  const rxLamp = document.getElementById("rx-lamp");
  const rxState = document.getElementById("rx-state");
  const signalBar = document.getElementById("signal");
  const drops = document.getElementById("drops");
  const modeHint = document.getElementById("mode-hint");
  const warn = document.getElementById("warn");
  const selftest = document.getElementById("selftest");
  const proto = document.getElementById("proto");
  const txCanvas = document.getElementById("tx-wave");
  const rxCanvas = document.getElementById("rx-wave");
  const modeButtons = document.querySelectorAll("[data-mode]");

  proto.textContent =
    "About " +
    info.charsPerSec.toFixed(1) +
    " characters per second. Each character is a " +
    info.frameMs +
    " ms chirp plus dual tones from " +
    info.lowHz[0] +
    "–" +
    info.highHz[info.highHz.length - 1] +
    " Hz, with a parity check. Fast typing waits in a queue. Backspace is sent. Anyone in the room can decode the sound with this page.";

  const storedVolume = localStorage.getItem("airtype-volume");
  if (storedVolume !== null && Number.isFinite(Number(storedVolume))) volume.value = storedVolume;

  let txText = "";
  let rxText = "";
  let hearMode = "mic";
  let audioCtx = null;
  let masterGain = null;
  let txAnalyser = null;
  let rxAnalyser = null;
  let nextTime = 0;
  const queue = [];
  let pumpTimer = null;
  let playing = false;
  let dropped = 0;
  let localDecoder = null;
  let micDecoder = null;
  let micStream = null;
  let micNode = null;
  let micMute = null;
  let listening = false;

  const probe = modem.selfTest();
  selftest.textContent = probe.ok ? "Modem self-test passed" : "Modem self-test failed";
  selftest.classList.toggle("bad", !probe.ok);

  function renderTx() {
    txArea.value = txText;
    txArea.selectionStart = txArea.selectionEnd = txText.length;
    txArea.scrollTop = txArea.scrollHeight;
  }

  function renderRx() {
    rxArea.value = rxText;
    rxArea.scrollTop = rxArea.scrollHeight;
  }

  function setQueue() {
    queueLabel.textContent = queue.length ? queue.length + " waiting" : "Queue empty";
    const onAir = playing || queue.length > 0;
    txLamp.classList.toggle("on", onAir);
    txState.textContent = onAir ? "On air" : "Idle";
  }

  function noteDrops(count) {
    dropped += count;
    drops.textContent = dropped ? dropped + " dropped" : "";
  }

  function applyChars(bytes) {
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      if (b === 8) rxText = rxText.slice(0, -1);
      else if (b === 9) rxText += "\t";
      else if (b === 10) rxText += "\n";
      else if (b >= 32 && b < 127) rxText += String.fromCharCode(b);
    }
    renderRx();
  }

  function pushLocal(samples) {
    if (hearMode !== "local" || !audioCtx) return;
    if (!localDecoder) localDecoder = new modem.StreamingDecoder(audioCtx.sampleRate);
    const rate = audioCtx.sampleRate;
    const tail = new Float32Array(Math.round(rate * 0.05));
    const all = new Float32Array(samples.length + tail.length);
    all.set(samples, 0);
    all.set(tail, samples.length);
    const chunk = Math.max(1, Math.round(rate * 0.02));
    for (let i = 0; i < all.length; i += chunk) {
      const result = localDecoder.push(all.subarray(i, Math.min(all.length, i + chunk)));
      if (result.bytes.length) applyChars(result.bytes);
      if (result.errors) noteDrops(result.errors);
    }
  }

  function ensureAudio() {
    if (audioCtx) return audioCtx;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new Ctx();
    masterGain = audioCtx.createGain();
    masterGain.gain.value = Number(volume.value);
    txAnalyser = audioCtx.createAnalyser();
    txAnalyser.fftSize = 2048;
    masterGain.connect(txAnalyser);
    txAnalyser.connect(audioCtx.destination);
    return audioCtx;
  }

  function schedule(samples) {
    const ctx = audioCtx;
    const buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
    buffer.copyToChannel(samples, 0);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(masterGain);
    const now = ctx.currentTime;
    if (nextTime < now + 0.02) nextTime = now + 0.05;
    source.start(nextTime);
    nextTime += buffer.duration;
    source.onended = () => {
      if (queue.length === 0 && ctx.currentTime >= nextTime - 0.02) {
        playing = false;
        setQueue();
      }
    };
  }

  async function pump() {
    const ctx = ensureAudio();
    if (ctx.state === "suspended") await ctx.resume();
    playing = true;
    setQueue();
    const now = ctx.currentTime;
    while (queue.length && nextTime < now + 0.35) {
      const byte = queue.shift();
      const samples = modem.encodeByte(byte, ctx.sampleRate);
      schedule(samples);
      pushLocal(samples);
    }
    setQueue();
    if (queue.length) {
      pumpTimer = window.setTimeout(pump, 30);
    } else {
      pumpTimer = null;
    }
  }

  function sendByte(byte) {
    queue.push(byte & 0xff);
    if (!pumpTimer) pump();
    else setQueue();
  }

  function typeChar(ch) {
    const code = ch === "\n" ? 10 : ch.charCodeAt(0);
    if (code !== 10 && (code < 32 || code > 126)) return;
    txText += ch === "\n" ? "\n" : ch;
    renderTx();
    sendByte(code);
  }

  function backspace() {
    if (!txText.length) return;
    txText = txText.slice(0, -1);
    renderTx();
    sendByte(8);
  }

  txArea.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "Backspace") {
      event.preventDefault();
      backspace();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      typeChar("\n");
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      return;
    }
    if (event.key.length === 1) {
      const code = event.key.charCodeAt(0);
      if (code >= 32 && code <= 126) {
        event.preventDefault();
        typeChar(event.key);
      }
    }
  });

  txArea.addEventListener("paste", (event) => {
    event.preventDefault();
    const text = event.clipboardData.getData("text").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "\n" || (ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) <= 126)) typeChar(ch);
    }
  });

  txArea.addEventListener("input", () => {
    if (txArea.value !== txText) renderTx();
  });

  volume.addEventListener("input", () => {
    const value = Number(volume.value);
    localStorage.setItem("airtype-volume", String(value));
    if (masterGain) masterGain.gain.value = value;
  });

  function setMode(mode) {
    hearMode = mode;
    modeButtons.forEach((button) => {
      const on = button.dataset.mode === mode;
      button.setAttribute("aria-checked", on ? "true" : "false");
    });
    if (mode === "local") {
      modeHint.textContent = "Decoding the audio this computer is about to play. Use this to try it without a second machine.";
      if (localDecoder) localDecoder.reset();
    } else {
      modeHint.textContent = "Decoding the microphone. Turn speakers up on the other computer and type there.";
    }
  }

  modeButtons.forEach((button) => {
    button.addEventListener("click", () => setMode(button.dataset.mode));
  });

  function onMicChunk(samples) {
    if (!listening || !micDecoder) return;
    let peakAbs = 0;
    for (let i = 0; i < samples.length; i++) {
      const a = Math.abs(samples[i]);
      if (a > peakAbs) peakAbs = a;
    }
    if (peakAbs >= 0.98) {
      warn.hidden = false;
      warn.textContent = "Lower the sender volume — the microphone is clipping.";
    } else if (listening) {
      warn.hidden = true;
    }
    const result = micDecoder.push(samples);
    signalBar.style.transform = "scaleX(" + Math.min(1, result.peak / 0.8) + ")";
    if (result.peak > 0.35) {
      rxState.textContent = "Hearing a frame";
      rxLamp.classList.add("on");
    } else if (listening) {
      rxState.textContent = "Listening";
      rxLamp.classList.remove("on");
    }
    if (hearMode === "mic") {
      if (result.bytes.length) applyChars(result.bytes);
      if (result.errors) noteDrops(result.errors);
    }
  }

  async function startMic() {
    warn.hidden = true;
    const ctx = ensureAudio();
    if (ctx.state === "suspended") await ctx.resume();
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
      video: false,
    });
    micStream = stream;
    micDecoder = new modem.StreamingDecoder(ctx.sampleRate);
    const source = ctx.createMediaStreamSource(stream);
    rxAnalyser = ctx.createAnalyser();
    rxAnalyser.fftSize = 2048;
    source.connect(rxAnalyser);

    if (ctx.audioWorklet) {
      await ctx.audioWorklet.addModule("js/capture-worklet.js");
      micNode = new AudioWorkletNode(ctx, "airtype-capture");
      micNode.port.onmessage = (event) => onMicChunk(event.data);
      source.connect(micNode);
    } else {
      micNode = ctx.createScriptProcessor(2048, 1, 1);
      micNode.onaudioprocess = (event) => {
        onMicChunk(new Float32Array(event.inputBuffer.getChannelData(0)));
      };
      source.connect(micNode);
      micMute = ctx.createGain();
      micMute.gain.value = 0;
      micNode.connect(micMute);
      micMute.connect(ctx.destination);
    }

    listening = true;
    listenBtn.textContent = "Stop";
    listenBtn.setAttribute("aria-pressed", "true");
    rxState.textContent = "Listening";
    rxLamp.classList.add("live");
  }

  function stopMic() {
    listening = false;
    if (micStream) {
      micStream.getTracks().forEach((track) => track.stop());
      micStream = null;
    }
    if (micNode) {
      micNode.disconnect();
      micNode = null;
    }
    if (micMute) {
      micMute.disconnect();
      micMute = null;
    }
    micDecoder = null;
    rxAnalyser = null;
    listenBtn.textContent = "Listen";
    listenBtn.setAttribute("aria-pressed", "false");
    rxState.textContent = "Microphone off";
    rxLamp.classList.remove("on", "live");
    signalBar.style.transform = "scaleX(0)";
    warn.hidden = true;
  }

  listenBtn.addEventListener("click", async () => {
    if (listening) {
      stopMic();
      return;
    }
    listenBtn.disabled = true;
    try {
      await startMic();
    } catch (error) {
      rxState.textContent = "Microphone blocked";
      const denied = error && (error.name === "NotAllowedError" || error.name === "SecurityError");
      warn.hidden = false;
      warn.textContent = denied
        ? "The browser blocked the microphone. Allow it in the address bar, then press Listen again."
        : "The microphone could not be opened. Check that one is connected and try again.";
    } finally {
      listenBtn.disabled = false;
    }
  });

  document.getElementById("clear-tx").addEventListener("click", () => {
    txText = "";
    renderTx();
    txArea.focus();
  });

  document.getElementById("clear-rx").addEventListener("click", () => {
    rxText = "";
    dropped = 0;
    drops.textContent = "";
    renderRx();
    if (localDecoder) localDecoder.reset();
    if (micDecoder) micDecoder.reset();
  });

  function drawWave(canvas, analyser) {
    const ctx = canvas.getContext("2d");
    const width = canvas.width;
    const height = canvas.height;
    ctx.clearRect(0, 0, width, height);
    ctx.strokeStyle = canvas.dataset.tone === "send" ? "#f0b429" : "#3ee0c5";
    ctx.lineWidth = 2;
    ctx.beginPath();
    if (!analyser) {
      ctx.moveTo(0, height / 2);
      ctx.lineTo(width, height / 2);
      ctx.stroke();
      return;
    }
    const data = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(data);
    const step = Math.max(1, Math.floor(data.length / width));
    for (let x = 0; x < width; x++) {
      const v = data[x * step] / 128 - 1;
      const y = height / 2 + v * (height * 0.42);
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  function frame() {
    drawWave(txCanvas, txAnalyser);
    drawWave(rxCanvas, rxAnalyser);
    window.requestAnimationFrame(frame);
  }
  window.requestAnimationFrame(frame);

  const desktop = window.matchMedia("(min-width: 900px)").matches;
  if (desktop) txArea.focus();
})();
