/**
 * Lightweight WebGL1 3D Cylindrical Carousel Renderer (~4 KB, zero dependencies).
 * Maps crisp rounded-square poster textures onto true curved cylinder arcs so
 * side cards wrap smoothly away from the viewer in real perspective.
 */

const VS_SRC = `
  attribute vec3 aPos;
  attribute vec2 aUv;
  uniform mat4 uProj;
  uniform float uCamZ;
  varying vec2 vUv;
  varying float vDepth;
  void main() {
    vec4 viewPos = vec4(aPos.x, aPos.y, aPos.z - uCamZ, 1.0);
    gl_Position = uProj * viewPos;
    vUv = aUv;
    vDepth = aPos.z;
  }
`;

const FS_SRC = `
  precision mediump float;
  uniform sampler2D uTex;
  uniform float uShade;
  varying vec2 vUv;
  varying float vDepth;
  void main() {
    vec4 col = texture2D(uTex, vUv);
    if (col.a < 0.01) discard;
    float light = mix(uShade, 1.0, clamp((vDepth + 0.2) / 1.35, 0.0, 1.0));
    gl_FragColor = vec4(col.rgb * light, col.a);
  }
`;

function compileShader(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(s) || 'Shader compile error');
  }
  return s;
}

function makePerspective(fovRad, aspect, near, far) {
  const f = 1.0 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}

function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function paintPosterCanvas(canvas, { title, img, fallbackColors, isCenter }) {
  const size = 1024;
  if (canvas.width !== size || canvas.height !== size) {
    canvas.width = size;
    canvas.height = size;
  }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, size, size);

  ctx.save();
  roundRectPath(ctx, 4, 4, size - 8, size - 8, 64);
  ctx.clip();

  // Base editorial gradient
  const grad = ctx.createLinearGradient(0, 0, size, size);
  grad.addColorStop(0, fallbackColors[0]);
  grad.addColorStop(1, fallbackColors[1]);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  // Cover-fit poster image if loaded
  if (img && img.complete && img.naturalWidth > 0) {
    const iw = img.naturalWidth;
    const ih = img.naturalHeight;
    const scale = Math.max(size / iw, size / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    ctx.drawImage(img, (size - dw) / 2, (size - dh) / 2, dw, dh);
  }

  // Smooth lower legibility scrim
  const scrim = ctx.createLinearGradient(0, size * 0.42, 0, size);
  scrim.addColorStop(0, 'rgba(10, 14, 28, 0)');
  scrim.addColorStop(0.55, 'rgba(10, 14, 28, 0.38)');
  scrim.addColorStop(1, 'rgba(10, 14, 28, 0.88)');
  ctx.fillStyle = scrim;
  ctx.fillRect(0, 0, size, size);

  // Subtle top highlight rim
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
  ctx.lineWidth = 4;
  roundRectPath(ctx, 6, 6, size - 12, size - 12, 62);
  ctx.stroke();

  // Crisp editorial movie title baked onto texture so it warps around the cylinder
  ctx.fillStyle = '#FFFFFF';
  ctx.textBaseline = 'bottom';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
  ctx.shadowBlur = 18;
  ctx.shadowOffsetY = 4;

  const fontSize = title.length > 22 ? 62 : (title.length > 14 ? 74 : 84);
  ctx.font = `700 ${fontSize}px "Bricolage Grotesque", system-ui, -apple-system, sans-serif`;

  const maxWidth = size - 120;
  const words = (title || 'Untitled').split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (ctx.measureText(test).width <= maxWidth) {
      line = test;
    } else {
      if (line) lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  const visibleLines = lines.slice(-3);

  const bottomPad = isCenter ? 225 : 88;
  const lineHeight = fontSize * 1.12;
  visibleLines.forEach((ln, idx) => {
    const y = size - bottomPad - (visibleLines.length - 1 - idx) * lineHeight;
    ctx.fillText(ln, 64, y, maxWidth);
  });

  ctx.restore();
  return canvas;
}

export function createCylinderEngine(canvas) {
  const gl = canvas.getContext('webgl', { alpha: true, antialias: true, premultipliedAlpha: false });
  if (!gl) return null;

  const vs = compileShader(gl, gl.VERTEX_SHADER, VS_SRC);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FS_SRC);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;

  const aPos = gl.getAttribLocation(prog, 'aPos');
  const aUv = gl.getAttribLocation(prog, 'aUv');
  const uProj = gl.getUniformLocation(prog, 'uProj');
  const uCamZ = gl.getUniformLocation(prog, 'uCamZ');
  const uTex = gl.getUniformLocation(prog, 'uTex');
  const uShade = gl.getUniformLocation(prog, 'uShade');

  const vbo = gl.createBuffer();
  const textures = new Map();

  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

  const SEGS = 36;
  const vertBuf = new Float32Array((SEGS + 1) * 2 * 5);

  function uploadTexture(key, sourceCanvas) {
    let tex = textures.get(key);
    if (!tex) {
      tex = gl.createTexture();
      textures.set(key, tex);
    }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceCanvas);
    return tex;
  }

  function renderFrame({ width, height, radius, camZ, fovDeg, cardArc, cardHeight, slotAngle, scrollPos, cards }) {
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    gl.useProgram(prog);
    const proj = makePerspective((fovDeg * Math.PI) / 180, width / Math.max(1, height), 0.1, 20);
    gl.uniformMatrix4fv(uProj, false, proj);
    gl.uniform1f(uCamZ, camZ);
    gl.uniform1i(uTex, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(aUv);
    gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 20, 12);

    const n = cards.length;
    if (n === 0) return [];

    // Draw visible curved cards back-to-front so center overlaps properly
    const drawList = [];
    for (let i = 0; i < n; i += 1) {
      let delta = i - scrollPos;
      if (n > 1) {
        const half = n / 2;
        while (delta > half) delta -= n;
        while (delta < -half) delta += n;
      }
      if (Math.abs(delta) > 1.38) continue;
      drawList.push({ i, delta, angle: delta * slotAngle });
    }
    drawList.sort((a, b) => Math.abs(b.angle) - Math.abs(a.angle));

    const halfH = cardHeight / 2;
    const hitBoxes = [];

    for (const item of drawList) {
      const tex = textures.get(item.i);
      if (!tex) continue;

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1f(uShade, Math.abs(item.delta) < 0.2 ? 0.96 : 0.84);

      const startA = item.angle - cardArc / 2;
      const endA = item.angle + cardArc / 2;
      let ptr = 0;
      for (let s = 0; s <= SEGS; s += 1) {
        const u = s / SEGS;
        const a = startA + u * (endA - startA);
        const x = radius * Math.sin(a);
        const z = radius * Math.cos(a);

        // Top vertex (v = 0)
        vertBuf[ptr++] = x;
        vertBuf[ptr++] = halfH;
        vertBuf[ptr++] = z;
        vertBuf[ptr++] = u;
        vertBuf[ptr++] = 0;

        // Bottom vertex (v = 1)
        vertBuf[ptr++] = x;
        vertBuf[ptr++] = -halfH;
        vertBuf[ptr++] = z;
        vertBuf[ptr++] = u;
        vertBuf[ptr++] = 1;
      }

      gl.bufferData(gl.ARRAY_BUFFER, vertBuf, gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, (SEGS + 1) * 2);

      // Compute projected 2D bounding X range for click detection
      const projectX = (a) => {
        const x = radius * Math.sin(a);
        const z = radius * Math.cos(a);
        const viewZ = camZ - z;
        const ndcX = (x * proj[0]) / viewZ;
        return (ndcX * 0.5 + 0.5);
      };
      const x0 = projectX(startA);
      const x1 = projectX(endA);
      hitBoxes.push({
        idx: item.i,
        delta: item.delta,
        minX: Math.min(x0, x1),
        maxX: Math.max(x0, x1),
      });
    }

    return hitBoxes;
  }

  function destroy() {
    for (const tex of textures.values()) gl.deleteTexture(tex);
    textures.clear();
    gl.deleteBuffer(vbo);
    gl.deleteProgram(prog);
  }

  return { uploadTexture, renderFrame, destroy };
}
