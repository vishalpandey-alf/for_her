// GLSL ES 3.00 sources for Moon mode. WebGL2 only: textureGrad and
// sRGB8_ALPHA8 sampling are the reasons (see MoonRenderer for the fallback policy).

export const FULLSCREEN_VS = `#version 300 es
// Oversized triangle from gl_VertexID: no vertex buffer needed.
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// ---------------------------------------------------------------- stars ----
export const STAR_VS = `#version 300 es
layout(location = 0) in vec2 aPos;    // NDC, projected on the CPU when size changes
layout(location = 1) in float aBright; // 0..1 from magnitude
layout(location = 2) in vec3 aColor;
uniform float uDpr;
out float vBright;
out vec3 vColor;
out float vSize;
void main() {
  vBright = aBright;
  vColor = aColor;
  // 1..2 CSS px. Never larger than 2 CSS px (acceptance test 6).
  float s = mix(1.0, 2.0, smoothstep(0.35, 1.0, aBright)) * uDpr;
  vSize = s;
  gl_PointSize = s;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

export const STAR_FS = `#version 300 es
precision highp float;
uniform float uFade;
uniform float uGain;
in float vBright;
in vec3 vColor;
in float vSize;
out vec4 o;
void main() {
  vec2 d = (gl_PointCoord - 0.5) * vSize;          // offset from sprite centre, in px
  float g = exp(-dot(d, d) * 1.6);                 // soft ~0.6 px sigma, so no aliasing
  float lin = vBright * vBright * uGain * uFade;   // perceptual -> linear light
  o = vec4(vColor * lin * g, 1.0);
}`;

// ----------------------------------------------------------------- moon ----
export const MOON_FS = `#version 300 es
precision highp float;
precision highp sampler2D;

uniform vec2  uCenter;      // disc centre, device px, GL origin (y up)
uniform float uRadius;      // disc radius, device px
uniform mat3  uViewFromBody;
uniform mat3  uBodyFromView;
uniform sampler2D uColor;   // sRGB8_ALPHA8: sampling returns linear light
uniform sampler2D uSlopeX;  // R8, 0.5 = flat
uniform sampler2D uSlopeY;
uniform vec3  uLight;       // unit light direction in view space
uniform float uSurge;       // opposition surge, normalised to 1 at zero phase
uniform float uRelief;
uniform float uSlopeMax;
uniform float uLonOffset;   // turns
uniform float uSat;
uniform float uMoonGain;    // reveal * albedo scale

out vec4 o;
const float PI = 3.14159265358979;

void main() {
  vec2 p = (gl_FragCoord.xy - uCenter) / uRadius;
  float r = length(p);
  // Analytic coverage: exact limb at any resolution, antialiased over 1 px.
  float cov = clamp((1.0 - r) * uRadius + 0.5, 0.0, 1.0);

  float rc = min(r, 1.0);
  vec3 nv = vec3(p, sqrt(max(1.0 - rc * rc, 0.0)));
  if (r > 1.0) nv = vec3(normalize(p), 0.0);
  vec3 nb = uBodyFromView * nv;

  float lat = asin(clamp(nb.y, -1.0, 1.0));
  float lon = atan(nb.x, nb.z);
  vec2 uv = vec2(lon / (2.0 * PI) + 0.5 + uLonOffset, 0.5 - lat / PI);

  // Seam-safe gradients. atan() jumps at lon = +-PI, which would make dFdx(u)
  // huge on the seam and select the lowest mip (a visible line). u2 is the same
  // coordinate shifted half a turn, so it jumps somewhere else; whichever of
  // the two is smooth at this pixel gives the correct footprint.
  float u2 = fract(uv.x + 0.5);
  vec2 dx1 = dFdx(uv), dy1 = dFdy(uv);
  vec2 dx2 = vec2(dFdx(u2), dFdx(uv.y)), dy2 = vec2(dFdy(u2), dFdy(uv.y));
  float sx = abs(dx1.x) < abs(dx2.x) ? dx1.x : dx2.x;
  float sy = abs(dy1.x) < abs(dy2.x) ? dy1.x : dy2.x;
  vec2 gx = vec2(sx, dx1.y), gy = vec2(sy, dy1.y);
  vec2 uvw = vec2(fract(uv.x), clamp(uv.y, 0.0, 1.0));

  vec3 albedo = textureGrad(uColor, uvw, gx, gy).rgb;

  // Relief: slope maps -> tilt of the body-space normal in the local east/north frame.
  vec3 east = vec3(nb.z, 0.0, -nb.x);
  east = east / max(length(east), 1e-4);
  vec3 north = cross(nb, east);
  vec2 s = vec2(textureGrad(uSlopeX, uvw, gx, gy).r, textureGrad(uSlopeY, uvw, gx, gy).r) * 2.0 - 1.0;
  s *= uSlopeMax * uRelief;
  vec3 nbp = normalize(nb - s.x * east - s.y * north);
  vec3 np = normalize(uViewFromBody * nbp);

  // Lommel-Seeliger: mu0 / (mu0 + mu). At zero phase this is flat across the
  // disc out to the limb, as in photographs of the full Moon.
  float mu0 = max(dot(np, uLight), 0.0);
  float mu  = max(np.z, 1e-3);
  float ls  = 2.0 * mu0 / (mu0 + mu);

  vec3 c = albedo * ls * uSurge * uMoonGain;
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(lum), c, uSat);

  o = vec4(c * cov, cov); // premultiplied
}`;

// ----------------------------------------------------------------- glow ----
// Bright-pass + 2x2 box downsample (the box kills single-pixel star flicker).
export const BRIGHT_FS = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uTexel;      // texel size of the SOURCE
uniform float uThreshold;
out vec4 o;
void main() {
  vec2 uv = gl_FragCoord.xy * 2.0 * uTexel;
  vec3 c = (texture(uSrc, uv + uTexel * vec2(-0.5, -0.5)).rgb + texture(uSrc, uv + uTexel * vec2(0.5, -0.5)).rgb +
            texture(uSrc, uv + uTexel * vec2(-0.5, 0.5)).rgb + texture(uSrc, uv + uTexel * vec2(0.5, 0.5)).rgb) * 0.25;
  float m = max(max(c.r, c.g), c.b);
  float k = max(m - uThreshold, 0.0) / max(m, 1e-4);   // keep only the energy above the threshold
  o = vec4(c * k, 1.0);
}`;

export const COPY_FS = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uInvSize;    // 1 / destination size
out vec4 o;
void main() { o = vec4(texture(uSrc, gl_FragCoord.xy * uInvSize).rgb, 1.0); }`;

// 9-tap separable gaussian. uStep widens the kernel without more taps.
export const BLUR_FS = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uDir;        // (1/w, 0) or (0, 1/h) of the target
uniform float uStep;
uniform vec2 uInvSize;
out vec4 o;
void main() {
  vec2 uv = gl_FragCoord.xy * uInvSize;
  vec2 d = uDir * uStep;
  vec3 c = texture(uSrc, uv).rgb * 0.227027;
  c += (texture(uSrc, uv + d).rgb + texture(uSrc, uv - d).rgb) * 0.1945946;
  c += (texture(uSrc, uv + d * 2.0).rgb + texture(uSrc, uv - d * 2.0).rgb) * 0.1216216;
  c += (texture(uSrc, uv + d * 3.0).rgb + texture(uSrc, uv - d * 3.0).rgb) * 0.054054;
  c += (texture(uSrc, uv + d * 4.0).rgb + texture(uSrc, uv - d * 4.0).rgb) * 0.016216;
  o = vec4(c, 1.0);
}`;

// ------------------------------------------------------------ composite ----
export const COMPOSITE_FS = `#version 300 es
precision highp float;
uniform sampler2D uScene;
uniform sampler2D uBloomTex;
uniform sampler2D uHaloTex;
uniform vec2  uRes;
uniform float uExposure;
uniform float uVignette;
uniform float uBloom;
uniform float uHalo;
out vec4 o;

vec3 aces(vec3 x) { // Narkowicz fit of the ACES filmic curve
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}
vec3 toSrgb(vec3 c) {
  return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
}
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  vec3 c = texture(uScene, uv).rgb;
  c += texture(uBloomTex, uv).rgb * uBloom + texture(uHaloTex, uv).rgb * uHalo; // linear-light glow
  c *= uExposure;
  c = aces(c);
  vec2 q = (uv - 0.5) * vec2(uRes.x / uRes.y, 1.0);
  c *= 1.0 - uVignette * smoothstep(0.35, 1.1, length(q));
  c = toSrgb(c);
  // Static triangular dither, +-1 LSB: breaks banding in dark gradients. No animation, so no grain.
  float d = hash12(gl_FragCoord.xy) + hash12(gl_FragCoord.xy + 17.0) - 1.0;
  o = vec4(c + d / 255.0, 1.0);
}`;
