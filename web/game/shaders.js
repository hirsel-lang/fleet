// GLSL ES 3.00 sources. Ship-local frame: +z bow, +y up, sail front faces aft (-z).

const SHIP = `
vec3 rotY(vec3 p, float a){ float c=cos(a), s=sin(a); return vec3(p.x*c + p.z*s, p.y, -p.x*s + p.z*c); }
vec3 rotZ(vec3 p, float a){ float c=cos(a), s=sin(a); return vec3(p.x*c - p.y*s, p.x*s + p.y*c, p.z); }
vec3 rotX(vec3 p, float a){ float c=cos(a), s=sin(a); return vec3(p.x, p.y*c - p.z*s, p.y*s + p.z*c); }
vec3 shipDir(vec3 d, vec4 ip, vec4 ir){ return rotY(rotZ(rotX(d, ir.y), ir.x), ip.w); }
vec3 shipPoint(vec3 p, vec4 ip, vec4 ir){ return shipDir(p*ir.w, ip, ir) + ip.xyz; }
`;

const FOG = `
uniform vec3 uFog; uniform float uFogNear; uniform float uFogFar;
vec3 fogged(vec3 c, float d){ return mix(c, uFog, smoothstep(uFogNear, uFogFar, d)); }
`;

// Ship rig points, kept in sync with meshes.js.
export const RIG = {
  tiller: [0, 2.15, -2.35],
  desk: [0, 1.3, -1.05],
  masthead: [0, 7.42, 0.3],
  neck: [0, 3.06, -2.66],
  mastZ: 0.3,
  sailW: 5.6,
  sailH: 3.5,
  sailY0: 2.55,
  sailZ: -0.12,
};

const v3 = (a) => `vec3(${a.map((x) => x.toFixed(3)).join(',')})`;

export const CEL_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec3 aColor;
layout(location=3) in vec4 aFlags;   // material, flex, part, -
layout(location=4) in vec3 aOutN;
layout(location=5) in vec4 iPos;     // x y z yaw
layout(location=6) in vec4 iRot;     // heel pitch pose scale
layout(location=7) in vec4 iHue;     // rgb luff
layout(location=8) in vec4 iWind;    // apparent-wind angle (local, toward), strength, fade share
layout(location=9) in vec4 iLamp;    // rgb, yard swing
uniform mat4 uViewProj; uniform vec3 uCamPos; uniform float uTime; uniform float uOutline; uniform float uMotion;
out vec3 vColor; out vec3 vNormal; out vec3 vWorld; flat out float vMat; flat out vec3 vLamp; flat out float vFade;
${SHIP}
const vec3 TILLER=${v3(RIG.tiller)}; const vec3 DESK=${v3(RIG.desk)};
const vec3 MASTHEAD=${v3(RIG.masthead)}; const vec3 NECK=${v3(RIG.neck)}; const float MASTZ=${RIG.mastZ.toFixed(3)};
vec3 flutter(vec3 q, float flex, float amp, float seed){
  float w = sin(flex*7.0 - uTime*11.0*uMotion + seed) * flex * amp;
  return q + vec3(w, w*0.35, 0.0);
}
void main(){
  vec3 p=aPos, n=aNormal, on=aOutN; float part=aFlags.z; float flex=aFlags.y;
  vec3 poseOff = (DESK - TILLER) * iRot.z;
  float wstr = iWind.y; float luff = iHue.w; float seed = iPos.x*0.37 + iPos.z*0.11;
  if (part > 0.5 && part < 1.5) {
    p += poseOff;
  } else if (part > 1.5 && part < 2.5) {
    vec3 q = flutter(p - MASTHEAD, flex, 0.10 + 0.45*luff, seed);
    q.y -= flex*flex*0.9*(1.0 - wstr);
    q = rotY(q, iWind.x); n = rotY(n, iWind.x); on = rotY(on, iWind.x);
    p = MASTHEAD + q;
  } else if (part > 2.5 && part < 3.5) {
    vec3 q = flutter(p - NECK, flex, 0.05 + 0.25*luff, seed + 1.7);
    q.y -= flex*0.35*(1.0 - wstr);
    q = rotY(q, iWind.x); n = rotY(n, iWind.x); on = rotY(on, iWind.x);
    p = NECK + q + poseOff;
  } else if (part > 3.5) {
    vec3 q = rotY(p - vec3(0.0, 0.0, MASTZ), iLamp.w);
    n = rotY(n, iLamp.w); on = rotY(on, iLamp.w);
    p = q + vec3(0.0, 0.0, MASTZ);
  }
  vec3 world = shipPoint(p, iPos, iRot);
  vNormal = shipDir(n, iPos, iRot);
  if (uOutline > 0.0) {
    vec3 won = normalize(shipDir(on, iPos, iRot));
    float d = distance(world, uCamPos);
    world += won * uOutline * clamp(d * 0.0019, 0.014, 0.9);
  }
  vWorld = world; vMat = aFlags.x; vLamp = iLamp.rgb; vFade = iWind.z;
  vColor = aColor;
  if (aFlags.x > 0.5 && aFlags.x < 1.5) vColor = iHue.rgb;
  else if (aFlags.x > 1.5 && aFlags.x < 2.5) vColor = iHue.rgb * 0.6 + vec3(0.04);
  gl_Position = uViewProj * vec4(world, 1.0);
}`;

export const CEL_FS = `#version 300 es
precision highp float;
in vec3 vColor; in vec3 vNormal; in vec3 vWorld; flat in float vMat; flat in vec3 vLamp; flat in float vFade;
uniform vec3 uLightDir, uLit, uShade, uRim, uCamPos, uGlass; uniform float uOutline;
${FOG}
out vec4 o;
const float BAYER[16] = float[16](0., 8., 2., 10., 12., 4., 14., 6., 3., 11., 1., 9., 15., 7., 13., 5.);
void main(){
  // A level-of-detail cross-fade (CEL_FADE_FS only, so the plain pass keeps early depth): the two
  // meshes split the pixels between them by a 4x4 pattern, the first keeping those under its share
  // and the second the rest.
#ifdef FADE
  {
    ivec2 c = ivec2(gl_FragCoord.xy) & 3;
    float t = (BAYER[c.x + 4 * c.y] + 0.5) / 16.0;
    if (vFade > 0.0 ? t >= vFade : t < -vFade) discard;
  }
#endif
  vec3 n = normalize(vNormal); vec3 v = normalize(uCamPos - vWorld);
  vec3 col;
  if (vMat > 2.5 && vMat < 3.5) col = vLamp;
  else if (vMat > 3.5 && vMat < 4.5) col = vColor;
  else if (vMat > 4.5) col = uGlass;
  else {
    float lit = step(0.1, dot(n, uLightDir));
    col = vColor * mix(uShade, uLit, lit);
    col += uRim * step(0.8, 1.0 - max(dot(n, v), 0.0)) * lit * 0.22;
  }
  if (uOutline > 0.0) col = vColor * uShade * 0.38 + uShade * 0.04;
  o = vec4(fogged(col, distance(vWorld, uCamPos)), 1.0);
}`;

export const WATER_VS = `#version 300 es
precision highp float;
layout(location=0) in vec2 aGrid;
// Per level (water.js waterLevels): centre x, z, cell, half-size; uLevel is the one drawn.
uniform vec4 uLevels[8]; uniform int uLevel;
uniform mat4 uViewProj; uniform vec3 uCamPos; uniform float uTime;
uniform vec4 uWaves[3]; uniform float uWaveScale;
out vec3 vWorld; out float vH; out vec2 vBase; out vec3 vNormal;
void main(){
  vec4 L = uLevels[uLevel];
  vec2 b = L.xy + aGrid * L.z;
  // Toward the level's edge its odd vertices slide onto the coarser lattice: none by 23 cells
  // from the eye, all by 30 (the edge is at least 31 away), so the level meets the next exactly.
  vec2 e = abs(b - uCamPos.xz);
  float m = clamp((max(e.x, e.y) - (L.w - 9.0 * L.z)) / (7.0 * L.z), 0.0, 1.0);
  b -= mod(aGrid, 2.0) * L.z * m;
  vec3 p = vec3(b.x, 0.0, b.y);
  float fade = 1.0 - smoothstep(140.0, 380.0, length(b - uCamPos.xz));
  float dhx = 0.0, dhz = 0.0;
  for (int i = 0; i < 3; i++) {
    vec4 w = uWaves[i];
    float k = 6.2831853 / w.w; float c = sqrt(9.8 / k);
    float f = k * (dot(w.xy, b) - c * uTime);
    float a = w.z * uWaveScale * fade;
    float cf = cos(f), sf = sin(f);
    p.xz += w.xy * (0.55 * a * cf);
    p.y += a * sf;
    float ak = a * k * cf;
    dhx += w.x * ak;
    dhz += w.y * ak;
  }
  vH = p.y; vWorld = p; vBase = b;
  vNormal = normalize(vec3(-dhx, 1.0, -dhz));
  gl_Position = uViewProj * vec4(p, 1.0);
}`;

export const WATER_FS = `#version 300 es
precision highp float;
in vec3 vWorld; in float vH; in vec2 vBase; in vec3 vNormal;
uniform vec3 uCamPos; uniform float uTime; uniform float uMotion;
uniform vec3 uDeep, uMid, uShoal, uFoam, uShade, uSunDir, uSunCol;
uniform float uGolden; uniform vec2 uWindDir;
uniform vec4 uShips[48]; uniform int uShipCount;
uniform vec4 uIsles[12]; uniform int uIsleCount;
${FOG}
out vec4 o;
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
void main(){
  vec3 vv = uCamPos - vWorld; float dist = length(vv); vec3 v = vv / dist;
  float sd = 1e5;
  for (int i = 0; i < 12; i++) {
    if (i >= uIsleCount) break;
    vec4 s = uIsles[i];
    vec2 id = vWorld.xz - s.xy;
    float reach = s.z + 23.0;
    if (abs(id.x) > reach || abs(id.y) > reach) continue;
    sd = min(sd, length(id) - s.z);
  }
  vec3 col = vH > 0.32 ? uMid : uDeep;
  col = mix(col, mix(uMid, uShoal, 0.55), step(sd, 22.0));
  col = mix(col, uShoal, step(sd, 10.0));
  float foam = step(sd, 1.4);
  if (sd > 0.0 && sd < 13.0) {
    float ring = fract((sd - uTime * 1.1 * uMotion) / 5.5);
    foam = max(foam, step(0.84, ring));
  }
  // crest ticks: short strokes across the swell on rising crests
  if (dist < 110.0 && vH > 0.12) {
    vec2 wd = uWindDir; vec2 q = vec2(dot(vBase, wd), dot(vBase, vec2(-wd.y, wd.x)));
    vec2 cs = vec2(2.6, 6.0); vec2 cell = floor(q / cs); vec2 f = fract(q / cs); float r = hash(cell);
    float tick = step(abs(f.x - 0.5), 0.07) * step(abs(f.y - (0.3 + r * 0.4)), 0.16) * step(0.5, r);
    foam = max(foam, tick * (1.0 - smoothstep(45.0, 110.0, dist)));
  }
  // hull shadows, contact rings and wakes
  float shadow = 0.0;
  for (int i = 0; i < 48; i++) {
    if (i >= uShipCount) break;
    vec4 s = uShips[i];
    vec2 d = vWorld.xz - s.xy;
    float lim = 7.0 + s.w * 5.0;
    if (abs(d.x) > lim || abs(d.y) > lim) continue;
    vec2 fw = vec2(sin(s.z), cos(s.z));
    float al = dot(d, fw); float si = dot(d, vec2(fw.y, -fw.x));
    float e = (al / 3.3) * (al / 3.3) + (si / 2.0) * (si / 2.0);
    shadow = max(shadow, 1.0 - step(1.0, e));
    float e2 = (al / 3.9) * (al / 3.9) + (si / 2.5) * (si / 2.5);
    foam = max(foam, step(0.82, e2) * step(e2, 1.0) * step(0.15, s.w + 0.2));
    float be = -al - 3.0; float len = 3.0 + s.w * 5.0;
    if (be > 0.0 && be < len && s.w > 0.3) {
      float arm = abs(abs(si) - be * 0.34);
      float fade = 1.0 - be / len;
      float dash = step(0.3, fract(be * 0.28 - uTime * 0.6 * uMotion));
      foam = max(foam, step(arm, 0.32 + be * 0.03) * step(1.0 - fade, hash(floor(vWorld.xz * 2.0)) * 0.9 + 0.05) * dash);
      foam = max(foam, step(abs(si), 0.45 + be * 0.06) * step(be, len * 0.55) * fade * 0.8);
    }
  }
  col = mix(col, col * uShade * 0.95, shadow * 0.55);
  col = mix(col, uFoam, foam);
  if (uGolden > 0.001) {
    vec3 n = normalize(vNormal);
    vec3 rf = reflect(-v, n);
    float g = smoothstep(0.93, 0.975, dot(rf, uSunDir)) * step(0.5, fract(dist * 0.12 + hash(floor(vWorld.xz * 0.25)) * 0.3));
    col = mix(col, uSunCol, g * uGolden);
  }
  o = vec4(fogged(col, dist), 1.0);
}`;

export const SKY_VS = `#version 300 es
precision highp float;
const vec2 P[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
out vec2 vNdc;
void main(){ vNdc = P[gl_VertexID]; gl_Position = vec4(vNdc, 0.9999, 1.0); }`;

export const SKY_FS = `#version 300 es
precision highp float;
in vec2 vNdc;
uniform mat4 uInvVP; uniform vec3 uCamPos;
uniform vec3 uZenith, uMidSky, uHorizon, uSunDir, uSunCol, uFog; uniform float uSunSize;
out vec4 o;
void main(){
  vec4 a = uInvVP * vec4(vNdc, 1.0, 1.0);
  vec3 dir = normalize(a.xyz / a.w - uCamPos);
  float h = dir.y;
  vec3 col = mix(uHorizon, uMidSky, smoothstep(0.0, 0.16, h));
  col = mix(col, uZenith, smoothstep(0.1, 0.65, h));
  if (h < 0.0) col = uFog;
  float sd = dot(dir, uSunDir);
  col = mix(col, uSunCol, 0.22 * smoothstep(0.96, 1.0, sd));
  col = mix(col, uSunCol, step(1.0 - uSunSize, sd) * step(-0.004, h));
  o = vec4(col, 1.0);
}`;

// The cel pass for ships in a level-of-detail cross-fade.
export const CEL_FADE_FS = CEL_FS.replace('precision highp float;', '#define FADE\nprecision highp float;');

export const SAIL_VS = `#version 300 es
precision highp float;
layout(location=0) in vec2 aUV;
layout(location=5) in vec4 iPos;
layout(location=6) in vec4 iRot;     // heel pitch, layer width filled, scale
layout(location=7) in vec4 iSail;   // layer(-1 cloth), billow, luff, tier(0 near,1 mid,2 far,3 pennant)
layout(location=8) in vec4 iSail2;  // stale, pattern, source aspect, yard swing
layout(location=9) in vec4 iHue;    // rgb, layer height filled
uniform mat4 uViewProj; uniform float uTime; uniform float uMotion;
out vec2 vUV; out vec3 vNormal; out vec3 vWorld; flat out vec4 vS; flat out vec4 vS2; flat out vec3 vHue; flat out vec2 vFill;
${SHIP}
void main(){
  float u = aUV.x, v = aUV.y; float W = ${RIG.sailW.toFixed(3)}, H = ${RIG.sailH.toFixed(3)};
  vec3 p = vec3((0.5 - u) * W, ${RIG.sailY0.toFixed(3)} + v * H, ${RIG.sailZ.toFixed(3)});
  float bow = 1.0 - (2.0*u - 1.0) * (2.0*u - 1.0);
  float sag = iSail.y * 0.06 * W * bow * (0.55 + 0.45 * sin(v * 3.14159));
  float rip = iSail.z * 0.02 * W * sin(u * 12.0 - uTime * 9.0 * uMotion + v * 3.0) * (0.3 + 0.7 * abs(2.0*u - 1.0)) * uMotion;
  p.z += sag + rip;
  vec3 q = rotY(p - vec3(0.0, 0.0, ${RIG.mastZ.toFixed(3)}), iSail2.w);
  p = q + vec3(0.0, 0.0, ${RIG.mastZ.toFixed(3)});
  vec3 world = shipPoint(p, iPos, iRot);
  vNormal = shipDir(rotY(vec3(0.0, 0.0, -1.0), iSail2.w), iPos, iRot);
  vUV = aUV; vWorld = world; vS = iSail; vS2 = iSail2; vHue = iHue.rgb; vFill = vec2(iRot.z, iHue.w);
  gl_Position = uViewProj * vec4(world, 1.0);
}`;

export const SAIL_FS = `#version 300 es
precision highp float;
precision highp sampler2DArray;
in vec2 vUV; in vec3 vNormal; in vec3 vWorld; flat in vec4 vS; flat in vec4 vS2; flat in vec3 vHue; flat in vec2 vFill;
uniform sampler2DArray uTex; uniform float uGain;
uniform vec3 uLightDir, uLit, uShade, uCamPos;
${FOG}
out vec4 o;
const vec3 CLOTH = vec3(0.945, 0.902, 0.812);
const vec3 ROPE = vec3(0.894, 0.812, 0.627);
const vec3 BAR = vec3(0.078, 0.094, 0.165);
vec3 sailcloth(vec2 uv, float pat, vec3 hue){
  vec3 c = CLOTH;
  vec2 p = vec2(uv.x * 1.6, uv.y);
  float m = 0.0;
  if (pat < 0.5) m = step(0.5, fract(uv.x * 3.0 + 0.25)) * step(0.2, uv.y) * step(uv.y, 0.8);
  else if (pat < 1.5) m = step(length(p - vec2(0.8, 0.5)), 0.27);
  else if (pat < 2.5) m = step(abs(fract(uv.y * 2.0 - abs(uv.x - 0.5) * 1.6) - 0.5), 0.17);
  else m = step(0.5, mod(floor(uv.x * 4.0) + floor(uv.y * 3.0), 2.0)) * step(0.12, uv.x) * step(uv.x, 0.88);
  c = mix(c, hue, m);
  c *= 1.0 - 0.07 * step(0.94, fract(uv.x * 6.0));
  return c;
}
const vec2 bz = vec2(0.03, 0.048); // the rope bezel's width and height in uv
// The sail at a whole tier: 0 sharp, 1 softened, 2 a 4x3 mosaic, 3 (or no layer) sailcloth.
vec3 look(vec2 uv, bool front, bool bezel, vec3 light, float layer, float tier){
  vec3 col;
  bool live = layer >= 0.0 && tier < 2.5;
  if (!live) {
    col = sailcloth(uv, vS2.y, vHue) * light;
    if (bezel) col = ROPE * light;
  } else if (bezel) {
    col = ROPE * light;
  } else {
    vec2 iu = (uv - bz) / (1.0 - 2.0 * bz);
    float ca = vS2.z / 1.6;
    vec2 cuv = iu;
    bool bar = false;
    if (ca < 1.0) { cuv.x = (iu.x - (1.0 - ca) * 0.5) / ca; bar = cuv.x < 0.0 || cuv.x > 1.0; }
    else { float cb = 1.0 / ca; cuv.y = (iu.y - (1.0 - cb) * 0.5) / cb; bar = cuv.y < 0.0 || cuv.y > 1.0; }
    if (bar) col = BAR;
    else {
      vec2 t = vec2(cuv.x, 1.0 - cuv.y);
      if (tier > 1.5) {
        vec2 g = cuv * vec2(4.0, 3.0); vec2 cell = floor(g); vec2 fr = fract(g);
        vec2 cc = (cell + 0.5) / vec2(4.0, 3.0);
        col = textureLod(uTex, vec3(vec2(cc.x, 1.0 - cc.y) * vFill, layer), 0.0).rgb;
        if (any(lessThan(fr, vec2(0.08))) || any(greaterThan(fr, vec2(0.92)))) col = BAR;
      } else {
        // The source fills the layer's top-left corner; stay half a texel inside it.
        vec2 half_ = 0.5 / vec2(textureSize(uTex, 0).xy);
        col = texture(uTex, vec3(clamp(t * vFill, half_, vFill - half_), layer), tier > 0.5 ? 1.0 : 0.0).rgb;
      }
      col *= uGain;
    }
    if (vS2.x > 0.5) {
      float l = dot(col, vec3(0.299, 0.587, 0.114));
      col = mix(col, vec3(l), 0.7) * 0.7;
      col = mix(col, vec3(1.0, 0.72, 0.29), step(0.86, fract((uv.x * 1.6 + uv.y) * 12.0)) * 0.45);
    }
    if (!front) {
      float weave = 0.9 + 0.1 * step(0.5, fract(uv.x * 110.0)) * step(0.5, fract(uv.y * 70.0));
      col *= 0.85 * weave;
    }
  }
  return col;
}
void main(){
  bool front = gl_FrontFacing;
  vec2 uv = vUV; if (!front) uv.x = 1.0 - uv.x;
  bool bezel = any(lessThan(uv, bz)) || any(greaterThan(uv, 1.0 - bz));
  vec3 n = normalize(vNormal); if (!front) n = -n;
  float lit = step(0.1, abs(dot(n, uLightDir)));
  vec3 light = mix(uShade, uLit, lit);
  // Between two tiers (a level-of-detail change under way) the sail is a mix of both looks.
  float tier = vS.w, t0 = floor(tier);
  vec3 col = look(uv, front, bezel, light, vS.x, t0);
  if (tier > t0) col = mix(col, look(uv, front, bezel, light, vS.x, t0 + 1.0), tier - t0);
  o = vec4(fogged(col, distance(vWorld, uCamPos)), 1.0);
}`;

export const RIBBON_VS = `#version 300 es
precision highp float;
layout(location=0) in vec2 aS;      // along [0,1], side -1/+1
layout(location=5) in vec4 iA;      // origin xyz, length
layout(location=6) in vec4 iB;      // phase, drift speed, width, alpha
uniform mat4 uViewProj; uniform vec3 uCamPos; uniform vec2 uWind; uniform vec2 uRibbonDrift; uniform float uTime; uniform float uSpan; uniform float uMotion;
out float vS; out float vL; flat out vec4 vB; out vec3 vWorld;
void main(){
  vec3 wd = vec3(uWind.x, 0.0, uWind.y); vec3 sd = vec3(-uWind.y, 0.0, uWind.x);
  vec3 o = iA.xyz + vec3(uRibbonDrift.x, 0.0, uRibbonDrift.y) * iB.y;
  vec2 rel = o.xz - uCamPos.xz; rel = mod(rel + uSpan * 0.5, uSpan) - uSpan * 0.5; o.xz = uCamPos.xz + rel;
  float s = aS.x; float L = iA.w;
  float ph = iB.x + uTime * 0.35 * uMotion;
  vec3 c = o + wd * (s * L) + sd * sin(s * 4.0 + ph) * 1.8 + vec3(0.0, sin(s * 3.0 + ph * 1.3) * 0.5, 0.0);
  vec3 tg = normalize(wd * L + sd * cos(s * 4.0 + ph) * 7.2);
  vec3 side = normalize(cross(tg, uCamPos - c));
  c += side * aS.y * iB.z;
  vS = s; vL = L; vB = iB; vWorld = c;
  gl_Position = uViewProj * vec4(c, 1.0);
}`;

export const RIBBON_FS = `#version 300 es
precision highp float;
in float vS; in float vL; flat in vec4 vB; in vec3 vWorld;
uniform vec3 uColor; uniform vec3 uCamPos; uniform float uTime; uniform float uMotion;
${FOG}
out vec4 o;
void main(){
  float dash = step(fract(vS * vL / 2.4 - uTime * 1.6 * uMotion - vB.x), 0.55);
  float a = vB.w * dash * smoothstep(0.0, 0.12, vS) * smoothstep(1.0, 0.88, vS);
  float d = distance(vWorld, uCamPos);
  a *= 1.0 - smoothstep(90.0, 160.0, d);
  if (a < 0.01) discard;
  o = vec4(fogged(uColor, d), a);
}`;

export const GLOW_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in float aAlpha;
uniform mat4 uViewProj; uniform vec3 uOrigin; uniform float uYaw;
out float vA;
void main(){
  float c = cos(uYaw), s = sin(uYaw);
  vec3 p = vec3(aPos.x * c + aPos.z * s, aPos.y, -aPos.x * s + aPos.z * c) + uOrigin;
  vA = aAlpha;
  gl_Position = uViewProj * vec4(p, 1.0);
}`;

export const GLOW_FS = `#version 300 es
precision highp float;
in float vA; uniform vec3 uColor; uniform float uAlpha;
out vec4 o;
void main(){ o = vec4(uColor * vA * uAlpha, 1.0); }`;
