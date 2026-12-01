// Thin WebGL2 helpers: program linking with uniform lookup and instanced layouts.

export function program(gl, vsSrc, fsSrc, name) {
  const sh = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error(`harbour: ${name} shader: ${gl.getShaderInfoLog(s)}`);
    }
    return s;
  };
  const p = gl.createProgram();
  gl.attachShader(p, sh(gl.VERTEX_SHADER, vsSrc));
  gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fsSrc));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error(`harbour: ${name} link: ${gl.getProgramInfoLog(p)}`);
  }
  const u = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(p, i);
    const key = info.name.replace(/\[0\]$/, '');
    u[key] = gl.getUniformLocation(p, info.name);
  }
  return { p, u };
}

// Interleaved cel vertex: pos3 normal3 color3 flags4 outlineNormal3 = 16 floats.
export const CEL_STRIDE = 16;

// A cel mesh's VAO over `instBuf`; pass `share` (another celVao) to reuse that mesh's vertices.
export function celVao(gl, data, instBuf, share = null) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vb = share ? share.vb : gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vb);
  if (!share) gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
  const st = CEL_STRIDE * 4;
  const attr = (loc, size, off) => {
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, st, off * 4);
  };
  attr(0, 3, 0); attr(1, 3, 3); attr(2, 3, 6); attr(3, 4, 9); attr(4, 3, 13);
  instanceAttrs(gl, instBuf, 5, 5);
  gl.bindVertexArray(null);
  return { vao, vb, count: share ? share.count : data.length / CEL_STRIDE };
}

// `count` consecutive vec4 instance attributes starting at `loc`.
export function instanceAttrs(gl, buf, loc, count) {
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  for (let i = 0; i < count; i++) {
    gl.enableVertexAttribArray(loc + i);
    gl.vertexAttribPointer(loc + i, 4, gl.FLOAT, false, count * 16, i * 16);
    gl.vertexAttribDivisor(loc + i, 1);
  }
}

export function dynamicBuffer(gl, floats) {
  const b = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, b);
  gl.bufferData(gl.ARRAY_BUFFER, floats * 4, gl.DYNAMIC_DRAW);
  return b;
}
