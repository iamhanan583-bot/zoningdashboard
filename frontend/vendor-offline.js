(function () {
  if (typeof window.JSZip === "undefined") {
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
    function crc32(bytes) {
      let c = 0xffffffff;
      for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    }
    class OfflineJSZip {
      constructor() {
        this._entries = [];
      }
      file(name, data) {
        this._entries.push({ name: String(name), data });
        return this;
      }
      async generateAsync() {
        const enc = new TextEncoder();
        const localParts = [];
        const centralParts = [];
        let offset = 0;
        for (const entry of this._entries) {
          const nameBytes = enc.encode(entry.name);
          let rawBytes;
          if (entry.data instanceof Uint8Array) rawBytes = entry.data;
          else if (typeof entry.data === "string") rawBytes = enc.encode(entry.data);
          else if (entry.data && typeof entry.data.arrayBuffer === "function") rawBytes = new Uint8Array(await entry.data.arrayBuffer());
          else rawBytes = new Uint8Array(0);

          const crc = crc32(rawBytes);
          const lh = new ArrayBuffer(30);
          const lv = new DataView(lh);
          lv.setUint32(0, 0x04034b50, true);
          lv.setUint16(4, 20, true);
          lv.setUint16(6, 0x0800, true);
          lv.setUint16(8, 0, true);
          lv.setUint16(10, 0, true);
          lv.setUint16(12, 0, true);
          lv.setUint32(14, crc, true);
          lv.setUint32(18, rawBytes.length, true);
          lv.setUint32(22, rawBytes.length, true);
          lv.setUint16(26, nameBytes.length, true);
          lv.setUint16(28, 0, true);
          localParts.push(new Uint8Array(lh), nameBytes, rawBytes);

          const ch = new ArrayBuffer(46);
          const cv = new DataView(ch);
          cv.setUint32(0, 0x02014b50, true);
          cv.setUint16(4, 20, true);
          cv.setUint16(6, 20, true);
          cv.setUint16(8, 0x0800, true);
          cv.setUint16(10, 0, true);
          cv.setUint16(12, 0, true);
          cv.setUint16(14, 0, true);
          cv.setUint32(16, crc, true);
          cv.setUint32(20, rawBytes.length, true);
          cv.setUint32(24, rawBytes.length, true);
          cv.setUint16(28, nameBytes.length, true);
          cv.setUint16(30, 0, true);
          cv.setUint16(32, 0, true);
          cv.setUint16(34, 0, true);
          cv.setUint16(36, 0, true);
          cv.setUint32(38, 0, true);
          cv.setUint32(42, offset, true);
          centralParts.push(new Uint8Array(ch), nameBytes);

          offset += 30 + nameBytes.length + rawBytes.length;
        }
        const centralSize = centralParts.reduce((s, a) => s + a.length, 0);
        const eocd = new ArrayBuffer(22);
        const ev = new DataView(eocd);
        ev.setUint32(0, 0x06054b50, true);
        ev.setUint16(4, 0, true);
        ev.setUint16(6, 0, true);
        ev.setUint16(8, this._entries.length, true);
        ev.setUint16(10, this._entries.length, true);
        ev.setUint32(12, centralSize, true);
        ev.setUint32(16, offset, true);
        ev.setUint16(20, 0, true);
        return new Blob([...localParts, ...centralParts, new Uint8Array(eocd)], { type: "application/zip" });
      }
    }
    window.JSZip = OfflineJSZip;
  }

  if (typeof window.Chart === "undefined") {
    class OfflinePieChart {
      constructor(ctxOrCanvas, config) {
        this.canvas = ctxOrCanvas && ctxOrCanvas.canvas ? ctxOrCanvas.canvas : ctxOrCanvas;
        this.ctx = this.canvas.getContext("2d");
        this.config = config || {};
        this._slices = [];
        this._hoverIdx = -1;
        this._setupSize();
        this._bindEvents();
        this.draw();
      }
      _setupSize() {
        const parent = this.canvas.parentElement;
        const w = Math.max(280, parent ? parent.clientWidth : 420);
        const h = Math.max(240, parent ? parent.clientHeight : 320);
        this.canvas.width = w;
        this.canvas.height = h;
      }
      _bindEvents() {
        this._onMove = (e) => {
          const rect = this.canvas.getBoundingClientRect();
          const x = e.clientX - rect.left;
          const y = e.clientY - rect.top;
          const dx = x - this._cx;
          const dy = y - this._cy;
          const dist = Math.hypot(dx, dy);
          let hit = -1;
          if (dist <= this._r) {
            let ang = Math.atan2(dy, dx);
            if (ang < -Math.PI / 2) ang += Math.PI * 2;
            for (const s of this._slices) {
              if (ang >= s.start && ang <= s.end) {
                hit = s.index;
                break;
              }
            }
          }
          if (hit !== this._hoverIdx) {
            this._hoverIdx = hit;
            this.draw();
          }
        };
        this._onLeave = () => {
          if (this._hoverIdx !== -1) {
            this._hoverIdx = -1;
            this.draw();
          }
        };
        this.canvas.addEventListener("mousemove", this._onMove);
        this.canvas.addEventListener("mouseleave", this._onLeave);
      }
      draw() {
        const ctx = this.ctx;
        const w = this.canvas.width;
        const h = this.canvas.height;
        ctx.clearRect(0, 0, w, h);

        const ds = (this.config.data && this.config.data.datasets && this.config.data.datasets[0]) || { data: [], backgroundColor: [] };
        const labels = (this.config.data && this.config.data.labels) || [];
        const values = ds.data || [];
        const colors = ds.backgroundColor || [];
        const total = values.reduce((a, b) => a + Number(b || 0), 0);

        this._cx = w * 0.5;
        this._cy = h * 0.5;
        this._r = Math.max(40, Math.min(w, h) * 0.42);
        this._slices = [];

        if (!total) {
          ctx.fillStyle = "#64748b";
          ctx.font = "13px sans-serif";
          ctx.textAlign = "center";
          ctx.fillText("No task data for selected filter", this._cx, this._cy);
          return;
        }

        let start = -Math.PI / 2;
        for (let i = 0; i < values.length; i++) {
          const val = Number(values[i] || 0);
          if (val <= 0) continue;
          const angle = (val / total) * Math.PI * 2;
          const end = start + angle;
          this._slices.push({ index: i, start, end, val, label: labels[i] || "", color: colors[i] || "#94a3b8" });
          ctx.beginPath();
          ctx.moveTo(this._cx, this._cy);
          ctx.arc(this._cx, this._cy, this._hoverIdx === i ? this._r + 4 : this._r, start, end);
          ctx.closePath();
          ctx.fillStyle = colors[i] || "#94a3b8";
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = "#ffffff";
          ctx.stroke();
          start = end;
        }

        // Draw counts (and % on wider slices) directly on each pie slice
        const lightColors = new Set(["#f59e0b", "#7dd3fc", "#fbbf24"]);
        for (const s of this._slices) {
          const span = s.end - s.start;
          const mid = (s.start + s.end) / 2;
          const r = (this._hoverIdx === s.index ? this._r + 4 : this._r) * 0.62;
          const lx = this._cx + Math.cos(mid) * r;
          const ly = this._cy + Math.sin(mid) * r;
          const pct = Math.round((s.val / total) * 100);
          const lbl = span >= 0.5 ? `${s.val} (${pct}%)` : `${s.val}`;
          ctx.font = "bold 12px sans-serif";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillStyle = lightColors.has((s.color || "").toLowerCase()) ? "#0f172a" : "#ffffff";
          ctx.fillText(lbl, lx, ly);
        }
        ctx.textBaseline = "alphabetic";

        if (this._hoverIdx >= 0) {
          const s = this._slices.find((x) => x.index === this._hoverIdx);
          if (s) {
            const pct = Math.round((s.val / total) * 100);
            const text = `${s.label}: ${s.val} / ${total} (${pct}%)`;
            ctx.font = "12px sans-serif";
            const tw = ctx.measureText(text).width + 16;
            const bx = Math.min(w - tw - 8, Math.max(8, this._cx - tw / 2));
            const by = 8;
            ctx.fillStyle = "rgba(15, 23, 42, 0.92)";
            ctx.fillRect(bx, by, tw, 24);
            ctx.fillStyle = "#ffffff";
            ctx.textAlign = "left";
            ctx.fillText(text, bx + 8, by + 16);
          }
        }
      }
      toBase64Image() {
        return this.canvas.toDataURL("image/png");
      }
      destroy() {
        this.canvas.removeEventListener("mousemove", this._onMove);
        this.canvas.removeEventListener("mouseleave", this._onLeave);
      }
    }
    window.Chart = OfflinePieChart;
  }
})();
