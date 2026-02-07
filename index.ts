import { spawn } from "bun";
import { randomUUID } from "crypto";
import { mkdir, unlink, readdir } from "fs/promises";
import { existsSync } from "fs";
import { join, extname } from "path";

// Ensure temp directories exist
await mkdir("uploads", { recursive: true });
await mkdir("outputs", { recursive: true });

// --- Types ---

interface Preset {
  category: string;
  name: string;
  description: string;
}

interface Job {
  id: string;
  status: "encoding" | "done" | "error";
  progress: number;
  eta: string;
  preset: string;
  inputPath: string;
  outputPath: string;
  originalFilename: string;
  error?: string;
}

// --- Preset Parsing ---

async function loadPresets(): Promise<Preset[]> {
  const proc = spawn(["HandBrakeCLI", "--preset-list"], {
    stdout: "pipe",
    stderr: "pipe",
  });

  const stderr = await new Response(proc.stderr).text();
  await proc.exited;

  const presets: Preset[] = [];
  let currentCategory = "";
  let currentName = "";
  let descLines: string[] = [];

  for (const line of stderr.split("\n")) {
    // Category line: "General/"
    if (/^[A-Za-z].*\/$/.test(line)) {
      // Flush previous preset
      if (currentName && currentCategory) {
        presets.push({
          category: currentCategory,
          name: currentName,
          description: descLines.join(" ").trim(),
        });
        currentName = "";
        descLines = [];
      }
      currentCategory = line.replace("/", "").trim();
      continue;
    }

    // Preset name line: "    Very Fast 1080p30"
    const nameMatch = line.match(/^    ([A-Za-z0-9].+)$/);
    if (nameMatch) {
      // Flush previous preset
      if (currentName && currentCategory) {
        presets.push({
          category: currentCategory,
          name: currentName,
          description: descLines.join(" ").trim(),
        });
      }
      currentName = nameMatch[1].trim();
      descLines = [];
      continue;
    }

    // Description line: "        H.264 video ..."
    const descMatch = line.match(/^        (.+)$/);
    if (descMatch && currentName) {
      descLines.push(descMatch[1].trim());
    }
  }

  // Flush last preset
  if (currentName && currentCategory) {
    presets.push({
      category: currentCategory,
      name: currentName,
      description: descLines.join(" ").trim(),
    });
  }

  return presets;
}

console.log("Loading HandBrake presets...");
const presets = await loadPresets();
console.log(`Loaded ${presets.length} presets`);

// --- Job Management ---

const jobs = new Map<string, Job>();

function getOutputExtension(presetName: string): string {
  const lower = presetName.toLowerCase();
  if (lower.includes("mkv") || lower.includes("matroska") || lower.includes("ffv1")) {
    return ".mkv";
  }
  // Special cases
  if (lower.includes("roku") && lower.includes("4k")) {
    return ".mkv";
  }
  return ".mp4";
}

function startEncode(job: Job) {
  const proc = spawn(
    [
      "HandBrakeCLI",
      "-i", job.inputPath,
      "-o", job.outputPath,
      "--preset", job.preset,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
    }
  );

  // Parse stdout for progress (HandBrake outputs progress to stdout, logs to stderr)
  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        // Process complete lines
        const lines = buffer.split("\r");
        buffer = lines.pop() || "";

        for (const line of lines) {
          // Match: "Encoding: task 1 of 1, 45.23 % (30.5 fps, avg 28.3 fps, ETA 00h02m15s)"
          const match = line.match(
            /Encoding: task \d+ of \d+, (\d+\.\d+) %(?:.*ETA (\d+h\d+m\d+s))?/
          );
          if (match) {
            job.progress = parseFloat(match[1]);
            job.eta = match[2] || "";
          }
        }
      }
    } catch {
      // Stream closed
    }
  })();

  proc.exited.then((code) => {
    if (code === 0) {
      job.status = "done";
      job.progress = 100;
      job.eta = "";
    } else {
      job.status = "error";
      job.error = `HandBrakeCLI exited with code ${code}`;
    }
  });
}

async function cleanupJob(job: Job) {
  try { await unlink(job.inputPath); } catch {}
  try { await unlink(job.outputPath); } catch {}
  jobs.delete(job.id);
}

// --- HTML UI ---

const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>HandBrake Web</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@300;400;500;600;700&family=IBM+Plex+Sans:wght@300;400;500;600&display=swap" rel="stylesheet">
<style>
  :root {
    --bg-deep: #08080a;
    --bg-surface: #0f1012;
    --bg-raised: #161719;
    --bg-input: #1a1b1e;
    --border: #2a2b2f;
    --border-focus: #e8530e;
    --accent: #e8530e;
    --accent-glow: rgba(232, 83, 14, 0.15);
    --accent-soft: #f4a261;
    --text-primary: #e8e6e3;
    --text-secondary: #8a8a8d;
    --text-tertiary: #555559;
    --success: #2cb67d;
    --success-glow: rgba(44, 182, 125, 0.12);
    --error: #e85353;
    --mono: 'JetBrains Mono', 'SF Mono', 'Fira Code', monospace;
    --sans: 'IBM Plex Sans', -apple-system, sans-serif;
  }

  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

  body {
    font-family: var(--sans);
    background: var(--bg-deep);
    color: var(--text-primary);
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow-x: hidden;
  }

  /* Subtle noise texture overlay */
  body::before {
    content: '';
    position: fixed;
    inset: 0;
    opacity: 0.025;
    background-image: url("data:image/svg+xml,%3Csvg viewBox='0 0 256 256' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");
    background-size: 256px;
    pointer-events: none;
    z-index: 9999;
  }

  /* Faint horizontal scan-lines */
  body::after {
    content: '';
    position: fixed;
    inset: 0;
    background: repeating-linear-gradient(
      0deg,
      transparent,
      transparent 2px,
      rgba(0,0,0,0.03) 2px,
      rgba(0,0,0,0.03) 4px
    );
    pointer-events: none;
    z-index: 9998;
  }

  .shell {
    width: 100%;
    max-width: 540px;
    padding: 1.5rem;
    animation: fadeUp 0.6s cubic-bezier(0.16, 1, 0.3, 1) both;
  }

  @keyframes fadeUp {
    from { opacity: 0; transform: translateY(16px); }
    to { opacity: 1; transform: translateY(0); }
  }

  /* Header */
  .header {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin-bottom: 2rem;
    padding-bottom: 1.25rem;
    border-bottom: 1px solid var(--border);
  }
  .header-icon {
    width: 36px;
    height: 36px;
    border-radius: 8px;
    background: linear-gradient(135deg, var(--accent), #c44000);
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .header-icon svg { width: 20px; height: 20px; }
  .header-text h1 {
    font-family: var(--mono);
    font-size: 1.05rem;
    font-weight: 600;
    letter-spacing: -0.02em;
    color: var(--text-primary);
  }
  .header-text p {
    font-size: 0.75rem;
    color: var(--text-tertiary);
    font-weight: 400;
    margin-top: 0.15rem;
    letter-spacing: 0.02em;
    text-transform: uppercase;
  }

  /* Card surface */
  .card {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 1.25rem;
    margin-bottom: 0.75rem;
    transition: border-color 0.25s;
  }

  /* Drop zone */
  .drop-zone {
    position: relative;
    border: 1.5px dashed var(--border);
    border-radius: 8px;
    padding: 2rem 1.5rem;
    text-align: center;
    cursor: pointer;
    transition: all 0.25s;
    background: var(--bg-raised);
  }
  .drop-zone:hover {
    border-color: var(--text-tertiary);
    background: var(--bg-input);
  }
  .drop-zone.drag-over {
    border-color: var(--accent);
    background: var(--accent-glow);
    box-shadow: inset 0 0 40px var(--accent-glow);
  }
  .drop-zone.has-file {
    border-color: var(--accent);
    border-style: solid;
    background: var(--accent-glow);
  }
  .drop-zone input { display: none; }

  .drop-icon {
    width: 40px;
    height: 40px;
    margin: 0 auto 0.75rem;
    border-radius: 10px;
    background: var(--bg-input);
    border: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: center;
    transition: all 0.25s;
  }
  .drop-zone:hover .drop-icon,
  .drop-zone.has-file .drop-icon {
    border-color: var(--accent);
    background: var(--accent-glow);
  }
  .drop-icon svg {
    width: 18px;
    height: 18px;
    color: var(--text-tertiary);
    transition: color 0.25s;
  }
  .drop-zone:hover .drop-icon svg,
  .drop-zone.has-file .drop-icon svg { color: var(--accent); }

  .drop-label {
    font-size: 0.85rem;
    color: var(--text-secondary);
    line-height: 1.5;
  }
  .drop-label strong {
    color: var(--accent);
    font-weight: 500;
  }
  .file-name {
    font-family: var(--mono);
    font-size: 0.8rem;
    color: var(--accent-soft);
    margin-top: 0.6rem;
    word-break: break-all;
    line-height: 1.4;
  }
  .file-meta {
    font-family: var(--mono);
    font-size: 0.7rem;
    color: var(--text-tertiary);
    margin-top: 0.2rem;
  }

  /* Section label */
  .field-label {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.5rem;
  }
  .field-label span {
    font-family: var(--mono);
    font-size: 0.7rem;
    font-weight: 500;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--text-tertiary);
  }
  .field-label::after {
    content: '';
    flex: 1;
    height: 1px;
    background: var(--border);
  }

  /* Select */
  .select-wrap {
    position: relative;
  }
  .select-wrap select {
    width: 100%;
    padding: 0.65rem 2.5rem 0.65rem 0.85rem;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg-input);
    color: var(--text-primary);
    font-family: var(--mono);
    font-size: 0.8rem;
    font-weight: 400;
    appearance: none;
    cursor: pointer;
    transition: all 0.2s;
    outline: none;
  }
  .select-wrap select:hover { border-color: var(--text-tertiary); }
  .select-wrap select:focus { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-glow); }
  .select-wrap optgroup {
    font-family: var(--sans);
    color: var(--text-tertiary);
    font-weight: 600;
    font-size: 0.75rem;
    text-transform: uppercase;
    letter-spacing: 0.05em;
  }
  .select-wrap option {
    font-family: var(--mono);
    color: var(--text-primary);
    background: var(--bg-input);
    padding: 0.4rem;
    font-weight: 400;
  }
  .select-chevron {
    position: absolute;
    right: 0.75rem;
    top: 50%;
    transform: translateY(-50%);
    pointer-events: none;
    color: var(--text-tertiary);
  }
  .select-chevron svg { width: 14px; height: 14px; }

  .preset-desc {
    font-size: 0.72rem;
    color: var(--text-tertiary);
    margin-top: 0.5rem;
    line-height: 1.5;
    min-height: 1rem;
    font-style: italic;
  }

  /* Button */
  .btn {
    width: 100%;
    padding: 0.7rem 1rem;
    border: none;
    border-radius: 6px;
    font-family: var(--mono);
    font-size: 0.8rem;
    font-weight: 600;
    letter-spacing: 0.03em;
    cursor: pointer;
    transition: all 0.2s;
    outline: none;
    text-transform: uppercase;
    position: relative;
    overflow: hidden;
  }
  .btn:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }
  .btn-encode {
    background: var(--accent);
    color: #fff;
    box-shadow: 0 1px 2px rgba(0,0,0,0.3), 0 0 0 0 var(--accent-glow);
  }
  .btn-encode:hover:not(:disabled) {
    background: #d44a0c;
    box-shadow: 0 2px 12px rgba(232, 83, 14, 0.3);
    transform: translateY(-1px);
  }
  .btn-encode:active:not(:disabled) {
    transform: translateY(0);
    box-shadow: 0 1px 2px rgba(0,0,0,0.3);
  }
  .btn-download {
    background: var(--success);
    color: #fff;
    margin-top: 0.75rem;
    box-shadow: 0 1px 2px rgba(0,0,0,0.3);
  }
  .btn-download:hover {
    background: #24a06e;
    box-shadow: 0 2px 12px var(--success-glow);
    transform: translateY(-1px);
  }

  /* Progress */
  .progress-card {
    display: none;
    animation: fadeUp 0.35s cubic-bezier(0.16, 1, 0.3, 1) both;
  }
  .progress-card.visible { display: block; }

  .progress-header {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    margin-bottom: 0.65rem;
  }
  .progress-pct {
    font-family: var(--mono);
    font-size: 1.5rem;
    font-weight: 700;
    color: var(--text-primary);
    letter-spacing: -0.03em;
    line-height: 1;
  }
  .progress-pct .pct-symbol {
    font-size: 0.85rem;
    font-weight: 400;
    color: var(--text-tertiary);
    margin-left: 1px;
  }
  .progress-eta {
    font-family: var(--mono);
    font-size: 0.7rem;
    color: var(--text-tertiary);
    letter-spacing: 0.02em;
  }

  .progress-track {
    width: 100%;
    height: 4px;
    background: var(--bg-input);
    border-radius: 2px;
    overflow: hidden;
    position: relative;
  }
  .progress-fill {
    height: 100%;
    background: var(--accent);
    border-radius: 2px;
    transition: width 0.5s cubic-bezier(0.16, 1, 0.3, 1);
    width: 0%;
    position: relative;
  }
  .progress-fill::after {
    content: '';
    position: absolute;
    right: 0;
    top: 0;
    width: 60px;
    height: 100%;
    background: linear-gradient(90deg, transparent, rgba(255,255,255,0.2));
    animation: shimmer 1.5s ease-in-out infinite;
  }
  @keyframes shimmer {
    0%, 100% { opacity: 0; }
    50% { opacity: 1; }
  }

  .progress-fill.done {
    background: var(--success);
  }
  .progress-fill.done::after { display: none; }

  /* Status */
  .status-msg {
    font-family: var(--mono);
    font-size: 0.72rem;
    text-align: center;
    margin-top: 0.75rem;
    min-height: 1rem;
    color: var(--text-tertiary);
    letter-spacing: 0.02em;
  }
  .status-msg.error { color: var(--error); }
  .status-msg.success { color: var(--success); }

  .download-wrap { text-align: center; }

  /* Footer */
  .footer {
    text-align: center;
    margin-top: 1.5rem;
    padding-top: 1rem;
    border-top: 1px solid var(--border);
  }
  .footer p {
    font-family: var(--mono);
    font-size: 0.65rem;
    color: var(--text-tertiary);
    letter-spacing: 0.04em;
  }

  /* Encoding state pulse on card */
  .card.encoding {
    border-color: var(--accent);
    box-shadow: 0 0 20px var(--accent-glow);
    animation: pulse-border 2s ease-in-out infinite;
  }
  @keyframes pulse-border {
    0%, 100% { box-shadow: 0 0 10px var(--accent-glow); }
    50% { box-shadow: 0 0 25px var(--accent-glow); }
  }
  .card.done-state {
    border-color: var(--success);
    box-shadow: 0 0 15px var(--success-glow);
  }
</style>
</head>
<body>
<div class="shell">

  <div class="header">
    <div class="header-icon">
      <svg viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <polygon points="5 3 19 12 5 21 5 3"/>
      </svg>
    </div>
    <div class="header-text">
      <h1>HandBrake Web</h1>
      <p>Video Encoder</p>
    </div>
  </div>

  <!-- Upload Card -->
  <div class="card" id="uploadCard">
    <div class="drop-zone" id="dropZone">
      <div class="drop-icon">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
          <polyline points="17 8 12 3 7 8"/>
          <line x1="12" y1="3" x2="12" y2="15"/>
        </svg>
      </div>
      <div class="drop-label">
        Drop video here or <strong>browse</strong>
      </div>
      <div class="file-name" id="fileName"></div>
      <div class="file-meta" id="fileMeta"></div>
      <input type="file" id="fileInput" accept="video/*,.mkv,.avi,.wmv,.flv,.mov,.mp4,.m4v,.ts,.mts,.m2ts">
    </div>
  </div>

  <!-- Preset Card -->
  <div class="card">
    <div class="field-label"><span>Preset</span></div>
    <div class="select-wrap">
      <select id="presetSelect"></select>
      <div class="select-chevron">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="6 9 12 15 18 9"/>
        </svg>
      </div>
    </div>
    <div class="preset-desc" id="presetDesc"></div>
  </div>

  <!-- Encode Button -->
  <button class="btn btn-encode" id="uploadBtn" disabled>Encode</button>

  <!-- Progress Card -->
  <div class="card progress-card" id="progressSection">
    <div class="progress-header">
      <div class="progress-pct" id="progressPct">0<span class="pct-symbol">%</span></div>
      <div class="progress-eta" id="progressEta"></div>
    </div>
    <div class="progress-track">
      <div class="progress-fill" id="progressBar"></div>
    </div>
  </div>

  <div class="status-msg" id="status"></div>
  <div class="download-wrap" id="downloadWrap"></div>

  <div class="footer">
    <p>HandBrakeCLI &middot; Bun.serve</p>
  </div>
</div>

<script>
  const $ = id => document.getElementById(id);
  const dropZone = $("dropZone");
  const fileInput = $("fileInput");
  const fileNameEl = $("fileName");
  const fileMetaEl = $("fileMeta");
  const presetSelect = $("presetSelect");
  const presetDesc = $("presetDesc");
  const uploadBtn = $("uploadBtn");
  const uploadCard = $("uploadCard");
  const progressSection = $("progressSection");
  const progressBar = $("progressBar");
  const progressPct = $("progressPct");
  const progressEta = $("progressEta");
  const statusEl = $("status");
  const downloadWrap = $("downloadWrap");

  let selectedFile = null;
  let presetMap = {};

  function formatBytes(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  function setFile(file) {
    selectedFile = file;
    fileNameEl.textContent = file.name;
    fileMetaEl.textContent = formatBytes(file.size);
    dropZone.classList.add("has-file");
    checkReady();
  }

  // --- Drop zone ---
  dropZone.addEventListener("click", () => fileInput.click());
  dropZone.addEventListener("dragover", e => { e.preventDefault(); dropZone.classList.add("drag-over"); });
  dropZone.addEventListener("dragleave", () => dropZone.classList.remove("drag-over"));
  dropZone.addEventListener("drop", e => {
    e.preventDefault();
    dropZone.classList.remove("drag-over");
    if (e.dataTransfer.files.length) setFile(e.dataTransfer.files[0]);
  });
  fileInput.addEventListener("change", () => {
    if (fileInput.files.length) setFile(fileInput.files[0]);
  });

  function checkReady() {
    uploadBtn.disabled = !(selectedFile && presetSelect.value);
  }

  // --- Load presets ---
  fetch("/api/presets")
    .then(r => r.json())
    .then(presets => {
      const groups = {};
      for (const p of presets) {
        if (!groups[p.category]) groups[p.category] = [];
        groups[p.category].push(p);
        presetMap[p.name] = p.description;
      }
      for (const [cat, items] of Object.entries(groups)) {
        const og = document.createElement("optgroup");
        og.label = cat;
        for (const item of items) {
          const opt = document.createElement("option");
          opt.value = item.name;
          opt.textContent = item.name;
          og.appendChild(opt);
        }
        presetSelect.appendChild(og);
      }
      presetSelect.dispatchEvent(new Event("change"));
      checkReady();
    });

  presetSelect.addEventListener("change", () => {
    presetDesc.textContent = presetMap[presetSelect.value] || "";
    checkReady();
  });

  // --- Upload & encode ---
  uploadBtn.addEventListener("click", async () => {
    if (!selectedFile || !presetSelect.value) return;

    uploadBtn.disabled = true;
    uploadBtn.textContent = "Uploading...";
    statusEl.textContent = "";
    statusEl.className = "status-msg";
    downloadWrap.innerHTML = "";
    progressSection.classList.add("visible");
    progressSection.classList.remove("done-state");
    progressSection.classList.add("encoding");
    progressBar.style.width = "0%";
    progressBar.classList.remove("done");
    progressPct.innerHTML = '0<span class="pct-symbol">%</span>';
    progressEta.textContent = "";

    const form = new FormData();
    form.append("file", selectedFile);
    form.append("preset", presetSelect.value);

    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/upload");

    xhr.upload.addEventListener("progress", (e) => {
      if (e.lengthComputable) {
        const pct = (e.loaded / e.total * 100).toFixed(1);
        progressBar.style.width = pct + "%";
        progressPct.innerHTML = pct + '<span class="pct-symbol">%</span>';
        const loadedMB = (e.loaded / 1024 / 1024).toFixed(1);
        const totalMB = (e.total / 1024 / 1024).toFixed(1);
        progressEta.textContent = loadedMB + " / " + totalMB + " MB";
        statusEl.textContent = "Uploading file...";
      }
    });

    xhr.onload = () => {
      if (xhr.status !== 200) {
        try {
          const err = JSON.parse(xhr.responseText);
          statusEl.textContent = err.error || "Upload failed";
        } catch { statusEl.textContent = "Upload failed"; }
        statusEl.className = "status-msg error";
        uploadBtn.disabled = false;
        uploadBtn.textContent = "Encode";
        progressSection.classList.remove("encoding");
        return;
      }
      const { id } = JSON.parse(xhr.responseText);
      uploadBtn.textContent = "Encoding...";
      statusEl.textContent = "Encoding in progress";
      progressBar.style.width = "0%";
      progressPct.innerHTML = '0<span class="pct-symbol">%</span>';
      progressEta.textContent = "";
      pollStatus(id);
    };

    xhr.onerror = () => {
      statusEl.textContent = "Upload failed — network error";
      statusEl.className = "status-msg error";
      uploadBtn.disabled = false;
      uploadBtn.textContent = "Encode";
      progressSection.classList.remove("encoding");
    };

    xhr.send(form);
  });

  function pollStatus(id) {
    const interval = setInterval(async () => {
      try {
        const res = await fetch("/api/status/" + id);
        const data = await res.json();

        const pct = data.progress.toFixed(1);
        progressBar.style.width = pct + "%";
        progressPct.innerHTML = pct + '<span class="pct-symbol">%</span>';
        progressEta.textContent = data.eta ? "ETA " + data.eta : "";

        if (data.status === "done") {
          clearInterval(interval);
          progressBar.style.width = "100%";
          progressBar.classList.add("done");
          progressPct.innerHTML = '100<span class="pct-symbol">%</span>';
          progressEta.textContent = "Complete";
          progressSection.classList.remove("encoding");
          progressSection.classList.add("done-state");
          statusEl.textContent = "Encoding complete";
          statusEl.className = "status-msg success";
          uploadBtn.textContent = "Encode";

          const btn = document.createElement("button");
          btn.className = "btn btn-download";
          btn.textContent = "Download";
          btn.addEventListener("click", () => {
            window.location.href = "/api/download/" + id;
            setTimeout(() => {
              selectedFile = null;
              fileNameEl.textContent = "";
              fileMetaEl.textContent = "";
              dropZone.classList.remove("has-file");
              progressSection.classList.remove("visible", "done-state");
              statusEl.textContent = "";
              statusEl.className = "status-msg";
              downloadWrap.innerHTML = "";
              uploadBtn.disabled = false;
              fileInput.value = "";
              checkReady();
            }, 2000);
          });
          downloadWrap.innerHTML = "";
          downloadWrap.appendChild(btn);
          uploadBtn.disabled = false;
        } else if (data.status === "error") {
          clearInterval(interval);
          progressSection.classList.remove("encoding");
          statusEl.textContent = data.error || "Encoding failed";
          statusEl.className = "status-msg error";
          uploadBtn.disabled = false;
          uploadBtn.textContent = "Encode";
        }
      } catch {
        clearInterval(interval);
        progressSection.classList.remove("encoding");
        statusEl.textContent = "Lost connection to server";
        statusEl.className = "status-msg error";
        uploadBtn.disabled = false;
        uploadBtn.textContent = "Encode";
      }
    }, 2000);
  }
</script>
</body>
</html>`;

// --- Server ---

const server = Bun.serve({
  port: 9550,
  maxRequestBodySize: 50 * 1024 * 1024 * 1024, // 50 GB
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    // GET / — Serve the HTML UI
    if (req.method === "GET" && path === "/") {
      return new Response(HTML, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // GET /api/presets — Return available presets
    if (req.method === "GET" && path === "/api/presets") {
      return Response.json(presets);
    }

    // POST /api/upload — Accept file upload, start encoding
    if (req.method === "POST" && path === "/api/upload") {
      const formData = await req.formData();
      const file = formData.get("file") as File | null;
      const preset = formData.get("preset") as string | null;

      if (!file || !preset) {
        return Response.json({ error: "Missing file or preset" }, { status: 400 });
      }

      // Validate preset exists
      if (!presets.some((p) => p.name === preset)) {
        return Response.json({ error: "Invalid preset" }, { status: 400 });
      }

      const id = randomUUID();
      const ext = extname(file.name) || ".mp4";
      const inputPath = join("uploads", `${id}${ext}`);
      const outputExt = getOutputExtension(preset);
      const outputPath = join("outputs", `${id}${outputExt}`);

      // Save uploaded file
      await Bun.write(inputPath, file);

      const job: Job = {
        id,
        status: "encoding",
        progress: 0,
        eta: "",
        preset,
        inputPath,
        outputPath,
        originalFilename: file.name,
      };

      jobs.set(id, job);
      startEncode(job);

      return Response.json({ id });
    }

    // GET /api/status/:id — Return job status
    const statusMatch = path.match(/^\/api\/status\/([a-f0-9-]+)$/);
    if (req.method === "GET" && statusMatch) {
      const job = jobs.get(statusMatch[1]);
      if (!job) {
        return Response.json({ error: "Job not found" }, { status: 404 });
      }
      return Response.json({
        status: job.status,
        progress: job.progress,
        eta: job.eta,
        error: job.error,
      });
    }

    // GET /api/download/:id — Stream the encoded file, then cleanup
    const downloadMatch = path.match(/^\/api\/download\/([a-f0-9-]+)$/);
    if (req.method === "GET" && downloadMatch) {
      const job = jobs.get(downloadMatch[1]);
      if (!job) {
        return Response.json({ error: "Job not found" }, { status: 404 });
      }
      if (job.status !== "done") {
        return Response.json({ error: "Job not done yet" }, { status: 400 });
      }

      const outputFile = Bun.file(job.outputPath);
      if (!await outputFile.exists()) {
        return Response.json({ error: "Output file missing" }, { status: 404 });
      }

      const outputExt = extname(job.outputPath);
      const baseName = job.originalFilename.replace(/\.[^.]+$/, "");
      const downloadName = `${baseName}_encoded${outputExt}`;

      // Schedule cleanup after response is sent
      setTimeout(() => cleanupJob(job), 1000);

      return new Response(outputFile, {
        headers: {
          "Content-Type": outputExt === ".mkv" ? "video/x-matroska" : "video/mp4",
          "Content-Disposition": `attachment; filename="${downloadName}"`,
        },
      });
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },
});

console.log(`HandBrake Web running at http://localhost:${server.port}`);
