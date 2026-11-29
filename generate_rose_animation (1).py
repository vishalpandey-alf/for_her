#!/usr/bin/env python3
"""
Cinematic 3D Red Rose Bouquet Animation (v3.1.0) -- forked from the Blue Tulip engine (v2.4.0)
===========================================================================================
Same software renderer, camera, timeline, backdrop, depth of field, dust/sparkles and CLI as the tulip version.
What is new:
  - Hybrid-tea rose heads: 30 petals in 5 whorls on a golden-angle (137.5 deg) spiral, solved at K=14 poses so the
    bud -> half-open -> full-bloom opening is continuous (outer whorl first, heart last)
  - Rose anatomy: stem -> peduncle neck -> swollen hip -> 5 sepals (2 leafy) -> petals, all coaxial and growth-synced
  - Smooth yellow-green stems with node swellings and hooked red-brown thorns
  - Compound pinnate leaves (5/3 serrated leaflets, midrib + secondary veins, glossy, bronze edge, stipules)
  - Velvet crimson petals (dark heart/creases, scarlet body, pale-pink rim, fine radial veins, grazing-angle sheen)
  - Optional dew droplets (--dew / --no-dew), drifting red petals in the final reveal
  v3.1.0 (look-dev + fixes on top of v3.0.0):
  - FIX: petals now use material "petal" (velvet sheen + scarlet SSS; they were lit with the tulip's blue tint)
  - 2x2 Catmull-Rom mesh refinement (REFINE) -> smooth shading instead of faceted quads
  - Petal planform made round-obovate; nesting radius monotone along the whole spiral; inner whorls stay coaxially wrapped
  - Per-petal spiral-rank painter's sort for camera-facing heads (removes sawtooth intersections); ribbon knot>loops>band order
  - Broader, darker, glossier leaflets; subtler dew; bigger bow with tails sized to stay inside the unchanged camera
  - Bloom/contact-shadow fixes (no pale outline around foliage)
  - Satin ribbon (band tied round the real stem bundle, knot, two bow loops, two swallow-tail tails) animated
    inside the reveal window (13.4 - 17.3 s) with anisotropic satin highlights and gentle flutter
"""

import os
import sys
import math
import time
import shutil
import subprocess
import multiprocessing as mp
import numpy as np
import cv2

# ============================================================================
# VIDEO & RENDER CONFIGURATION
# ============================================================================
WIDTH = 1920
HEIGHT = 1080
FPS = 30
DURATION = 18.0
TOTAL_FRAMES = int(FPS * DURATION)  # 540 frames
SHIFT = 3
SUBPIX = 1 << SHIFT
SHOW_HUD = False
REFINE_ON = True      # 2x2 Catmull-Rom mesh refinement for petals / leaves / sepals / ribbon (smooth shading)


# ============================================================================
# MATHEMATICAL, SPLINE & EASING UTILITIES
# ============================================================================
def clamp(x, lo=0.0, hi=1.0):
    return np.clip(x, lo, hi)


def smoothstep(edge0, edge1, x):
    t = np.clip((x - edge0) / np.maximum(1e-8, (edge1 - edge0)), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def smootherstep(edge0, edge1, x):
    t = np.clip((x - edge0) / np.maximum(1e-8, (edge1 - edge0)), 0.0, 1.0)
    return t * t * t * (t * (t * 6.0 - 15.0) + 10.0)


def normalize_v3(v):
    norm = np.linalg.norm(v, axis=-1, keepdims=True)
    return v / np.maximum(norm, 1e-8)


def rot_x(angle):
    c, s = math.cos(angle), math.sin(angle)
    return np.array([[1, 0, 0], [0, c, -s], [0, s, c]], dtype=np.float32)


def rot_y(angle):
    c, s = math.cos(angle), math.sin(angle)
    return np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]], dtype=np.float32)


def rot_z(angle):
    c, s = math.cos(angle), math.sin(angle)
    return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]], dtype=np.float32)


def build_basis_from_dir(direction, up_hint=np.array([0.0, 1.0, 0.0], dtype=np.float32)):
    """Construct an orthonormal 3x3 basis matrix whose local Y-axis aligns with `direction`."""
    y_axis = direction / max(1e-8, float(np.linalg.norm(direction)))
    if abs(float(np.dot(y_axis, up_hint))) > 0.92:
        up_hint = np.array([0.0, 0.0, 1.0], dtype=np.float32)
    x_axis = np.cross(up_hint, y_axis)
    x_axis /= max(1e-8, float(np.linalg.norm(x_axis)))
    z_axis = np.cross(x_axis, y_axis)
    z_axis /= max(1e-8, float(np.linalg.norm(z_axis)))
    return np.stack([x_axis, y_axis, z_axis], axis=-1).astype(np.float32)


def eval_cubic_bezier(p0, p1, p2, p3, u):
    """Evaluate 3D cubic Bezier spline and tangent vector for parameter array u in [0, 1]."""
    u = np.asarray(u, dtype=np.float32)[..., None]
    om = 1.0 - u
    pos = (om ** 3) * p0 + 3.0 * (om ** 2) * u * p1 + 3.0 * om * (u ** 2) * p2 + (u ** 3) * p3
    tan = 3.0 * (om ** 2) * (p1 - p0) + 6.0 * om * u * (p2 - p1) + 3.0 * (u ** 2) * (p3 - p2)
    return pos, tan


def compute_bishop_frame(T):
    """Compute a twist-free parallel transport frame (N1, N2) along tangent sequence T (Nu, 3)."""
    Nu = len(T)
    N1 = np.zeros_like(T)
    N2 = np.zeros_like(T)
    t0 = T[0]
    ref = np.array([0.0, 0.0, 1.0], dtype=np.float32)
    if abs(float(np.dot(t0, ref))) > 0.9:
        ref = np.array([1.0, 0.0, 0.0], dtype=np.float32)
    n1 = np.cross(t0, ref)
    n1 /= max(1e-8, float(np.linalg.norm(n1)))
    n2 = np.cross(t0, n1)
    N1[0], N2[0] = n1, n2

    for i in range(1, Nu):
        ti = T[i]
        n1_proj = n1 - np.dot(n1, ti) * ti
        norm_n1 = float(np.linalg.norm(n1_proj))
        if norm_n1 < 1e-6:
            n1_proj = np.cross(ti, n2)
            norm_n1 = float(np.linalg.norm(n1_proj))
        n1 = n1_proj / max(1e-8, norm_n1)
        n2 = np.cross(ti, n1)
        N1[i], N2[i] = n1, n2
    return N1, N2


# ============================================================================
# 3D BOTANICAL SURFACE ELEMENT
# ============================================================================
class BotanicalElement:
    def __init__(self, kind, P, C, wire_t0, wire_t1, surf_t0, surf_t1,
                 sss_strength=0.38, spec_strength=0.22, shininess=20.0,
                 wire_color=(0.35, 0.65, 0.95), wire_stride_u=4, wire_stride_v=3,
                 P_closed=None, C_closed=None, bloom_t0=None, bloom_t1=None,
                 extra_wire_t0=None, extra_wire_t1=None,
                 anchor=None, scale_t0=None, scale_t1=None, scale_init=1.0,
                 dof_layer="mid", pollen_tip=None, head_nod_phase=0.0, P_states=None):
        self.kind = kind
        # P_states: (K,Nu,Nv,3) pre-solved poses for continuous, length-preserving unfolding (K=1 -> fixed pose)
        self.P_states = P_states.astype(np.float32) if P_states is not None else None
        if self.P_states is not None:
            P = self.P_states[-1]
            P_closed = None
        self.P = P.astype(np.float32)
        self.P_closed = P_closed.astype(np.float32) if P_closed is not None else None
        self.C = np.clip(C, 0.0, 1.0).astype(np.float32)
        self.C_closed = np.clip(C_closed, 0.0, 1.0).astype(np.float32) if C_closed is not None else None
        self.wire_t0 = wire_t0
        self.wire_t1 = wire_t1
        self.surf_t0 = surf_t0
        self.surf_t1 = surf_t1
        self.sss_strength = sss_strength
        self.spec_strength = spec_strength
        self.shininess = shininess
        self.wire_color = np.array(wire_color, dtype=np.float32)
        self.wire_stride_u = wire_stride_u
        self.wire_stride_v = wire_stride_v
        self.bloom_t0 = bloom_t0 if bloom_t0 is not None else surf_t0
        self.bloom_t1 = bloom_t1 if bloom_t1 is not None else surf_t1
        self.extra_wire_t0 = extra_wire_t0
        self.extra_wire_t1 = extra_wire_t1
        self.anchor = np.asarray(anchor, dtype=np.float32) if anchor is not None else None
        self.scale_t0 = scale_t0
        self.scale_t1 = scale_t1
        self.scale_init = scale_init
        self.dof_layer = dof_layer
        self.pollen_tip = pollen_tip
        self.head_nod_phase = head_nod_phase
        self.material = "generic"      # petal | sepal | leaf | stem | satin
        self.overshoot = 0.0           # scale-in overshoot (ribbon knot / loops)
        self.flutter = 0.0             # post-growth ribbon flutter amplitude
        self.dew = None                # [(i, j, radius_px)] dew bead vertices
        self.dew_t0 = 1.0e9
        self.zextra = 0.0              # extra painter's-sort nudge toward the camera (ribbon knot / loops over band / tails)
        self.zoff = None               # per-head painter's-sort rank offset (world units, negative = nearer the camera)
        self.head_axis = None          # world-space flower axis (for the facing-aware rank sort)
        self.head_center = None        # world-space visual centre of the head (depth reference for the rank sort)

    def evaluate_mesh(self, t, wind_vec=None, clock=None):
        if self.P_states is not None:
            b_prog = smootherstep(self.bloom_t0, self.bloom_t1, t)
            K = self.P_states.shape[0]
            if K == 1:
                P = self.P_states[0].copy()
            else:
                s = b_prog * (K - 1)
                i0 = min(int(s), K - 2)
                f = s - i0
                P = self.P_states[i0] * (1.0 - f) + self.P_states[i0 + 1] * f
        elif self.P_closed is not None:
            b_prog = smootherstep(self.bloom_t0, self.bloom_t1, t)
            P = self.P_closed * (1.0 - b_prog) + self.P * b_prog
        else:
            b_prog = 1.0
            P = self.P.copy()

        if self.C_closed is not None:
            C = self.C_closed * (1.0 - b_prog) + self.C * b_prog
        else:
            C = self.C

        if self.anchor is not None and self.scale_t0 is not None:
            sc_prog = smootherstep(self.scale_t0, self.scale_t1, t)
            sc = self.scale_init + (1.0 - self.scale_init) * sc_prog + self.overshoot * math.sin(math.pi * sc_prog) * sc_prog
            if abs(sc - 1.0) > 1e-3:
                P = self.anchor + (P - self.anchor) * sc

        # Organic head wind nod (2-3 degrees sine with per-flower phase from 9s)
        if self.kind in ("petal", "stamen", "bud") and self.anchor is not None and t > 9.0:
            nod_amp = 0.045 * smootherstep(9.0, 13.0, t)
            if clock is not None:
                w_c = clock["w"]
                old_ang = nod_amp * math.sin((t - 9.0) * 1.85 + self.head_nod_phase)
                n_nod = max(1, int(round(1.85 * clock["T_L"] / (2.0 * math.pi))))
                new_ang = nod_amp * math.sin(n_nod * clock["phase"] + self.head_nod_phase)
                nod_ang = (1.0 - w_c) * old_ang + w_c * new_ang
            else:
                nod_ang = nod_amp * math.sin((t - 9.0) * 1.85 + self.head_nod_phase)
            P_rel = P - self.anchor
            c_nod, s_nod = math.cos(nod_ang), math.sin(nod_ang)
            # Nod in Z-Y
            y_nod = P_rel[..., 1] * c_nod - P_rel[..., 2] * s_nod
            z_nod = P_rel[..., 1] * s_nod + P_rel[..., 2] * c_nod
            P = self.anchor + np.stack([P_rel[..., 0], y_nod, z_nod], axis=-1)

        if wind_vec is not None and self.anchor is not None and self.kind in ("petal", "leaf", "stamen", "stem"):
            dist_from_anchor = np.linalg.norm(P - self.anchor, axis=-1, keepdims=True)
            sway_factor = (dist_from_anchor ** 1.35) * (0.28 if self.kind == "petal" else 0.22)
            P = P + sway_factor * wind_vec

        if self.kind == "ribbon" and self.flutter > 0.0 and t > self.surf_t1:
            fl = self.flutter * float(smootherstep(self.surf_t1, self.surf_t1 + 1.2, t))
            if clock is not None and clock["w"] >= 1.0 - 1e-6:
                assert fl >= self.flutter * (1.0 - 1e-5), f"Ribbon flutter not settled at w=1: {fl} < {self.flutter}"
            uu = np.linspace(0.0, 1.0, P.shape[0], dtype=np.float32)[:, None]
            ph0 = float(self.anchor[0]) * 3.0 if self.anchor is not None else float(P[-1, 0, 0]) * 5.0
            disp = np.zeros_like(P)
            if clock is not None:
                w_c = clock["w"]
                T_L = clock["T_L"]
                ph = clock["phase"]
                n_r1 = max(1, int(round(2.6 * T_L / (2.0 * math.pi))))
                n_r2 = max(1, int(round(2.1 * T_L / (2.0 * math.pi))))
                z_old = fl * (uu ** 1.4) * np.sin(uu * 5.0 - t * 2.6 + ph0)
                x_old = 0.55 * fl * (uu ** 1.4) * np.cos(uu * 4.2 - t * 2.1 + ph0)
                z_new = fl * (uu ** 1.4) * np.sin(uu * 5.0 - n_r1 * ph + ph0)
                x_new = 0.55 * fl * (uu ** 1.4) * np.cos(uu * 4.2 - n_r2 * ph + ph0)
                disp[..., 2] = (1.0 - w_c) * z_old + w_c * z_new
                disp[..., 0] = (1.0 - w_c) * x_old + w_c * x_new
            else:
                disp[..., 2] = fl * (uu ** 1.4) * np.sin(uu * 5.0 - t * 2.6 + ph0)
                disp[..., 0] = 0.55 * fl * (uu ** 1.4) * np.cos(uu * 4.2 - t * 2.1 + ph0)
            P = P + disp

        return P, C, b_prog


def smooth_quad_normals(N):
    """Soft shading: average each quad normal with its 8 neighbours (edge-clamped) to hide quad faceting."""
    if N.shape[0] < 3 or N.shape[1] < 3:
        return N
    Np = np.pad(N, ((1, 1), (1, 1), (0, 0)), mode="edge")
    acc = np.zeros_like(N)
    for di in range(3):
        for dj in range(3):
            w = 2.0 if (di == 1 and dj == 1) else 1.0
            acc += w * Np[di:di + N.shape[0], dj:dj + N.shape[1]]
    return normalize_v3(acc)


def refine2(A, clip01=False):
    """Interpolating 2x refinement of a (Nu, Nv, C) vertex grid along both axes (Catmull-Rom midpoints, linearly
    extrapolated ends). Original vertices are kept, so growth slicing / attachment points / dew indices (x2) stay valid.
    Rendering the refined mesh with per-quad normals gives smooth, Gouraud-like shading instead of visible facets."""
    out = A
    for ax in (0, 1):
        n = out.shape[ax]
        if n < 3:
            # too few rows for a cubic: plain linear midpoints
            a = np.take(out, np.arange(n - 1), axis=ax); b = np.take(out, np.arange(1, n), axis=ax)
            mid = 0.5 * (a + b)
        else:
            first = 2.0 * np.take(out, [0], axis=ax) - np.take(out, [1], axis=ax)
            last = 2.0 * np.take(out, [n - 1], axis=ax) - np.take(out, [n - 2], axis=ax)
            E = np.concatenate([first, out, last], axis=ax)
            e0 = np.take(E, np.arange(0, n - 1), axis=ax)
            e1 = np.take(E, np.arange(1, n), axis=ax)
            e2 = np.take(E, np.arange(2, n + 1), axis=ax)
            e3 = np.take(E, np.arange(3, n + 2), axis=ax)
            mid = (-e0 + 9.0 * e1 + 9.0 * e2 - e3) * (1.0 / 16.0)
        shape = list(out.shape); shape[ax] = 2 * n - 1
        res = np.empty(shape, dtype=out.dtype)
        sl_even = [slice(None)] * out.ndim; sl_even[ax] = slice(0, None, 2)
        sl_odd = [slice(None)] * out.ndim; sl_odd[ax] = slice(1, None, 2)
        res[tuple(sl_even)] = out
        res[tuple(sl_odd)] = mid
        out = res
    if clip01:
        out = np.clip(out, 0.0, 1.0)
    return out


# per-material mesh refinement factor used by render_frame (stems/thorns are already fine; they stay 1x)
REFINE = {"petal": 2, "leaf": 2, "sepal": 2, "satin": 2}


def slice_mesh_along_u(P, C, prog):
    Nu = P.shape[0]
    if prog >= 0.999:
        p00, p10, p11, p01 = P[:-1, :-1], P[1:, :-1], P[1:, 1:], P[:-1, 1:]
        d_u = 0.5 * ((p10 - p00) + (p11 - p01))
        d_v = 0.5 * ((p01 - p00) + (p11 - p10))
        normals = smooth_quad_normals(normalize_v3(np.cross(d_v, d_u)))
        c_quad = 0.25 * (C[:-1, :-1] + C[1:, :-1] + C[1:, 1:] + C[:-1, 1:])
        u_quad = np.linspace(0.0, 1.0, Nu - 1, dtype=np.float32)[:, None]
        return P, normals, c_quad, u_quad

    exact_u = max(1.02, prog * (Nu - 1))
    k = int(math.floor(exact_u))
    frac = exact_u - k
    if k >= Nu - 1:
        k = Nu - 2
        frac = 1.0

    P_sub = P[:k + 2].copy()
    C_sub = C[:k + 2].copy()
    if frac < 0.999:
        P_sub[k + 1] = P[k] * (1.0 - frac) + P[k + 1] * frac
        C_sub[k + 1] = C[k] * (1.0 - frac) + C[k + 1] * frac

    p00, p10, p11, p01 = P_sub[:-1, :-1], P_sub[1:, :-1], P_sub[1:, 1:], P_sub[:-1, 1:]
    d_u = 0.5 * ((p10 - p00) + (p11 - p01))
    d_v = 0.5 * ((p01 - p00) + (p11 - p10))
    normals = smooth_quad_normals(normalize_v3(np.cross(d_v, d_u)))
    c_quad = 0.25 * (C_sub[:-1, :-1] + C_sub[1:, :-1] + C_sub[1:, 1:] + C_sub[:-1, 1:])
    u_quad = (np.arange(k + 1, dtype=np.float32) / max(1, Nu - 1))[:, None]
    return P_sub, normals, c_quad, u_quad


def _ss(a, b, x):
    t = np.clip((x - a) / max(1e-8, (b - a)), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)

def tepal_planform(spec, U):
    s = np.maximum(0.0, np.sin(math.pi * np.clip(U, 0, 1) ** 0.80)) ** 0.46
    taper = 1.0 - 0.16 * _ss(0.82, 1.0, U) ** 1.5
    base = 0.26 * (1.0 - _ss(0.0, 0.22, U))
    return spec["wmax"] * (s * taper + base)

def tepal_midline(spec, o_eff, Un):
    """Integrate bend angle phi(U) along the tepal -> (r, y, phi) arrays; o_eff may exceed 1 (extra flare)."""
    L = spec["L"]
    t = float(np.clip(o_eff, 0.0, 1.6))
    pb = spec["cb"][0] + (spec["ob"][0] - spec["cb"][0]) * t
    pm = spec["cb"][1] + (spec["ob"][1] - spec["cb"][1]) * t
    pt = spec["cb"][2] + (spec["ob"][2] - spec["cb"][2]) * t
    s1 = _ss(0.0, 0.5, Un); s2 = _ss(0.30, 1.0, Un) ** 1.15; s3 = _ss(0.72, 1.0, Un)
    phi = pb + (pm - pb) * s1 + (pt - pm) * s2 + spec["curl"] * min(t, 1.0) * s3
    ds = L / (len(Un) - 1)
    pmid = 0.5 * (phi[1:] + phi[:-1])
    r = spec["rb"] + np.concatenate([[0.0], np.cumsum(ds * np.sin(pmid))])
    y = spec["y0"] + np.concatenate([[0.0], np.cumsum(ds * np.cos(pmid))])
    return r, y, phi


def tepal_surface_local(spec, o, rnd, Nu, Nv):
    """Return tepal vertices in the flower-local frame (y = flower axis) for open-amount `o` (0..1)."""
    U1 = np.linspace(0.0, 1.0, Nu, dtype=np.float32)
    V1 = np.linspace(-1.0, 1.0, Nv, dtype=np.float32)
    U, V = np.meshgrid(U1, V1, indexing="ij")
    o_eff = o * rnd["flare"]
    oc = float(np.clip(o_eff, 0.0, 1.0))
    r, y, phi = tepal_midline(spec, o_eff, U1.astype(np.float64))
    r = r[:, None].astype(np.float32); y = y[:, None].astype(np.float32); phi = phi[:, None].astype(np.float32)
    az = spec["az"] + rnd["az_jit"] + rnd["lean_az"] * oc * U      # petals drift slightly off-radial as they open
    S = spec["S"]
    w = tepal_planform(spec, U) * rnd["wid"]
    w_safe = np.maximum(w, 1e-3)

    # --- cross-section: wraps around the axis when closed (alpha = w/r), relaxes to a gentle cup when open
    alpha_c = np.clip(w / np.maximum(r, 0.02), 0.35, 1.50)
    a0, a1, a2 = spec["alpha_o"]
    alpha_o = (a0 * (1 - _ss(0, 0.25, U)) + (a1 - (a1 - a2) * _ss(0.3, 1.0, U)) * _ss(0, 0.25, U)) * rnd["cup"]
    alpha = alpha_c * (1 - oc) + alpha_o * oc
    kappa = alpha / w_safe
    x = V * w * (1.0 + rnd["skew"] * V)                                  # lateral coordinate with left/right asymmetry
    ang = kappa * x
    lat = np.sin(ang) / np.maximum(kappa, 1e-4)
    nrm = -(1.0 - np.cos(ang)) / np.maximum(kappa, 1e-4)                 # inward (toward axis)

    absV = np.abs(V)
    mtip = _ss(0.35, 1.0, U)
    medge = _ss(0.45, 1.0, absV)
    # imbricate overlap: one margin lifts outward, the other tucks inward (same chirality for the whole whorl)
    nrm = nrm + 0.014 * (1.0 - 0.55 * oc) * V * (1.0 - 0.5 * _ss(0.7, 1.0, U))
    # keel (midrib ridge) + two soft secondary ridges: delicate longitudinal relief
    nrm = nrm + 0.0075 * np.exp(-(V / 0.17) ** 2) * (1.0 - 0.45 * U) \
              + 0.0030 * np.exp(-((absV - 0.52) / 0.12) ** 2) * np.sin(math.pi * np.clip(U, 0, 1))
    # margin ruffles (open flowers): undulation along the length plus a rolled-back rim
    ruf = spec["ruf"] * rnd["ruf"] * oc
    ph = rnd["ph"]
    wave = np.sin(2.0 * math.pi * (3.7 * U) + ph[0] + 2.2 * V) + 0.55 * np.sin(2.0 * math.pi * (6.1 * U) + ph[1] - 3.1 * V)
    nrm = nrm + ruf * medge * mtip * wave
    nrm = nrm + 0.060 * oc * (absV ** 3) * _ss(0.50, 1.0, U) * rnd["roll"]      # rim rolls outward
    nrm = nrm + 0.022 * oc * np.sin(2.0 * math.pi * (0.75 * U + 0.30 * V) + ph[2]) * rnd["und"]  # slow organic undulation
    lat = lat + 0.18 * ruf * medge * mtip * np.cos(2.0 * math.pi * (3.7 * U) + ph[0] + 2.2 * V)   # wavy outline
    # roll twist
    tw = rnd["twist"] * oc * U ** 1.5
    lat2 = lat * np.cos(tw) - nrm * np.sin(tw)
    nrm2 = lat * np.sin(tw) + nrm * np.cos(tw)

    ca, sa = np.cos(az), np.sin(az)
    er = np.stack([ca, np.zeros_like(ca), sa], axis=-1)
    el = np.stack([-sa, np.zeros_like(sa), ca], axis=-1)
    yy = np.zeros_like(er); yy[..., 1] = 1.0
    sphi, cphi = np.sin(phi)[..., None], np.cos(phi)[..., None]
    n_out = cphi * er - sphi * yy
    M = r[..., None] * er + y[..., None] * yy
    P = M + lat2[..., None] * el + nrm2[..., None] * n_out
    return (P * S).astype(np.float32), U, V



def _mix(a, b, w):
    return a * (1.0 - w[..., None]) + b * w[..., None]


def _noise2(U, V, ph, f=(1.0, 1.0)):
    return (0.5 * np.sin(U * 3.3 * f[0] + V * 2.1 * f[1] + ph[0]) + 0.5 * np.sin(U * 6.7 * f[0] - V * 3.7 * f[1] + ph[1]))

# ============================================================================
# ROSE GEOMETRY: petals (phyllotactic spiral), sepals, colours
# ============================================================================
# Whorl table (units of flower scale S).  cb/ob = (base, mid, tip) bend angle of the midline from the
# flower axis for the CLOSED bud / fully OPEN pose.  Same solver as the tulip tepal (arc-length preserving).
ROSE_WHORLS = [
    dict(n=5, L=0.46, wmax=0.200, rb=0.060, y0=-0.060, cb=(0.40, 0.10, -0.50), ob=(0.42, 0.62, 0.95),
         curl=0.34, alpha_o=(1.20, 0.80, 0.50), ruf=0.020, flare=(0.92, 1.10), layer_k=0, nu=30, nv=29),
    dict(n=7, L=0.42, wmax=0.178, rb=0.047, y0=-0.040, cb=(0.34, 0.06, -0.58), ob=(0.34, 0.40, 0.52),
         curl=0.22, alpha_o=(1.30, 1.00, 0.70), ruf=0.016, flare=(0.90, 1.08), layer_k=1, nu=26, nv=25),
    dict(n=8, L=0.36, wmax=0.150, rb=0.034, y0=-0.020, cb=(0.28, 0.04, -0.62), ob=(0.22, 0.18, 0.14),
         curl=0.14, alpha_o=(1.40, 1.15, 0.90), ruf=0.012, flare=(0.88, 1.05), layer_k=2, nu=22, nv=21),
    dict(n=6, L=0.30, wmax=0.120, rb=0.022, y0=0.000, cb=(0.20, 0.02, -0.66), ob=(0.14, 0.06, -0.10),
         curl=0.06, alpha_o=(1.45, 1.25, 1.05), ruf=0.008, flare=(0.86, 1.03), layer_k=3, nu=20, nv=19),
    dict(n=4, L=0.24, wmax=0.092, rb=0.012, y0=0.020, cb=(0.10, 0.00, -0.72), ob=(0.08, 0.02, -0.30),
         curl=0.00, alpha_o=(1.50, 1.30, 1.15), ruf=0.004, flare=(0.84, 1.02), layer_k=4, nu=16, nv=15),
]
ROSE_PETALS_PER_HEAD = sum(w["n"] for w in ROSE_WHORLS)   # 30


def rose_petal_planform(spec, U):
    """Round obovate outline: two half-ellipses meeting at the widest point (~58% up), short narrow claw at the base.
    (The previous sin()^0.42 profile was almost a rounded rectangle -> straight-sided shards in the small heart petals.)"""
    Uc = np.clip(U, 0.0, 1.0)
    a = np.where(Uc < 0.58, (Uc - 0.58) / 0.58, (Uc - 0.58) / 0.42)
    s = np.sqrt(np.maximum(0.0, 1.0 - a * a)) ** 0.85
    claw = 0.16 * (1.0 - _ss(0.0, 0.22, Uc))
    return spec["wmax"] * np.maximum(s, claw)


def rose_petal_local(spec, o, rnd, Nu, Nv):
    """Rose petal in flower-local frame at openness o (0..1). Re-uses the arc-length preserving midline solver,
    but with a rose planform, central crease, rolled/reflexed margin and a notched top edge."""
    U1 = np.linspace(0.0, 1.0, Nu, dtype=np.float32)
    V1 = np.linspace(-1.0, 1.0, Nv, dtype=np.float32)
    U, V = np.meshgrid(U1, V1, indexing="ij")
    o_eff = o * rnd["flare"]
    oc = float(np.clip(o_eff, 0.0, 1.0))
    r, y, phi = tepal_midline(spec, o_eff, U1.astype(np.float64))
    r = r[:, None].astype(np.float32); y = y[:, None].astype(np.float32); phi = phi[:, None].astype(np.float32)
    az = spec["az"] + rnd["az_jit"] + rnd["lean_az"] * oc * U
    S = spec["S"]
    w = rose_petal_planform(spec, U) * rnd["wid"]
    # slight notch in the upper margin (outline dips at V=0)
    w = w * (1.0 - 0.0)
    w_safe = np.maximum(w, 1e-3)
    # Coaxial wrap: alpha_c = w/r makes the cross-section a cylinder around the flower axis (radius = r), so nested petals
    # of different r never cross.  Outer whorls relax toward a shallow cup (alpha_o) as they open; the INNER whorls keep
    # (almost) the coaxial wrap -> the heart stays a convolute spiral instead of petals cutting through each other.
    k_ = spec["layer_k"]
    alpha_c = np.clip(w / np.maximum(r, 0.02), 0.35, 1.60 if k_ < 2 else 2.30)
    a0, a1, a2 = spec["alpha_o"]
    alpha_o = (a0 * (1 - _ss(0, 0.25, U)) + (a1 - (a1 - a2) * _ss(0.3, 1.0, U)) * _ss(0, 0.25, U)) * rnd["cup"]
    mixw = (1.0, 0.85, 0.30, 0.12, 0.0)[min(k_, 4)]
    alpha = alpha_c * (1 - oc * mixw) + alpha_o * (oc * mixw)
    kappa = alpha / w_safe
    x = V * w * (1.0 + rnd["skew"] * V)
    ang = kappa * x
    lat = np.sin(ang) / np.maximum(kappa, 1e-4)
    nrm = -(1.0 - np.cos(ang)) / np.maximum(kappa, 1e-4)
    absV = np.abs(V)
    mtip = _ss(0.35, 1.0, U)
    medge = _ss(0.40, 1.0, absV)
    # convolute overlap (one margin lifts, other tucks) -> clean spiral stacking
    nrm = nrm + 0.016 * (1.0 - 0.45 * oc) * V * (1.0 - 0.5 * _ss(0.7, 1.0, U))
    # faint central crease + secondary ridges
    nrm = nrm - 0.004 * np.exp(-(V / 0.10) ** 2) * (1.0 - 0.3 * U)
    # margin ruffle / wave, stronger when open
    ruf = spec["ruf"] * rnd["ruf"] * (0.35 + 0.65 * oc) * ROSE_RUF
    ph = rnd["ph"]
    wave = np.sin(2.0 * math.pi * (2.6 * U) + ph[0] + 2.0 * V) + 0.5 * np.sin(2.0 * math.pi * (5.0 * U) + ph[1] - 2.6 * V)
    nrm = nrm + ruf * medge * mtip * wave
    # margin rolls outward (reflex) on open outer whorls: thicker curled edge
    nrm = nrm + (0.050 + 0.020 * (3 - min(spec["layer_k"], 3))) * oc * (absV ** 3) * _ss(0.45, 1.0, U) * rnd["roll"]
    # top edge gently dips in the middle (notched outline) and curls back
    nrm = nrm + 0.030 * oc * np.exp(-(V / 0.35) ** 2) * _ss(0.80, 1.0, U) * (spec["layer_k"] < 3)
    nrm = nrm + 0.014 * oc * np.sin(2.0 * math.pi * (0.7 * U + 0.3 * V) + ph[2]) * rnd["und"]
    lat = lat + 0.10 * ruf * medge * mtip * np.cos(2.0 * math.pi * (2.6 * U) + ph[0] + 2.0 * V) / max(spec["ruf"], 1e-3) * 0.02
    tw = rnd["twist"] * oc * U ** 1.5
    lat2 = lat * np.cos(tw) - nrm * np.sin(tw)
    nrm2 = lat * np.sin(tw) + nrm * np.cos(tw)
    ca, sa = np.cos(az), np.sin(az)
    er = np.stack([ca, np.zeros_like(ca), sa], axis=-1)
    el = np.stack([-sa, np.zeros_like(sa), ca], axis=-1)
    yy = np.zeros_like(er); yy[..., 1] = 1.0
    sphi, cphi = np.sin(phi)[..., None], np.cos(phi)[..., None]
    n_out = cphi * er - sphi * yy
    M = r[..., None] * er + y[..., None] * yy
    P = M + lat2[..., None] * el + nrm2[..., None] * n_out
    return (P * S).astype(np.float32), U, V


ROSE_PAL = dict(
    shadow=np.array([0.17, 0.000, 0.035], np.float32), deep=np.array([0.40, 0.004, 0.065], np.float32),
    body=np.array([0.64, 0.012, 0.085], np.float32), rich=np.array([0.78, 0.020, 0.100], np.float32),
    scarlet=np.array([0.93, 0.060, 0.120], np.float32), hot=np.array([0.98, 0.230, 0.160], np.float32),
    rim=np.array([0.93, 0.330, 0.400], np.float32), back=np.array([0.60, 0.040, 0.110], np.float32),
    green=np.array([0.36, 0.40, 0.10], np.float32),
)


def rose_colors(U, V, whorl_k, ph, tone, openness_hint=1.0):
    """Velvet crimson pigment: (outer-look, inner-look). Dark heart + creases, scarlet body, lighter scarlet-pink rim,
    fine radial veins. whorl_k 0=guard .. 4=heart."""
    P = ROSE_PAL
    absV = np.abs(V)
    n1 = _noise2(U, V, ph[:2]); n2 = _noise2(U, V, ph[2:4], (1.7, 1.3))
    fan = V * (1.0 + 0.9 * (1.0 - U))                     # veins radiate from the claw
    # vein frequency is tied to the mesh resolution (>= ~4 vertices per stripe) so the per-vertex colour never aliases
    nv_ = float(V.shape[1] - 1)
    f1, f2 = 0.62 * nv_, 0.95 * nv_
    vein = 0.5 + 0.5 * np.sin(fan * f1 + 2.0 * np.sin(U * 6.0 + ph[4]) + 1.2 * n1)
    vein2 = 0.5 + 0.5 * np.sin(fan * f2 + 3.0 * n2)
    vtex = (0.86 + 0.10 * vein + 0.04 * vein2)[..., None]
    heart = 0.55 + 0.45 * (whorl_k / 4.0) * 0.0 + 0.0
    wk = float(whorl_k)
    depth = 1.0 - 0.10 * wk                                # inner whorls slightly deeper
    tone_c = max(0.0, tone); tone_v = max(0.0, -tone)

    # ---- inner (concave, face-on) surface
    g = _ss(0.00, 0.55, U)
    inn = _mix(P["shadow"], P["deep"], _ss(0.00, 0.30, U))
    inn = _mix(inn, P["body"], g * (0.75 + 0.25 * n1))
    inn = _mix(inn, P["rich"], np.clip(0.55 * _ss(0.40, 0.90, U) * (0.6 + 0.4 * n2), 0, 1))
    inn = _mix(inn, P["scarlet"], np.clip(0.55 * _ss(0.60, 1.0, U) * (0.45 + 0.55 * absV) * (1.0 + 0.2 * tone_c), 0, 0.85))
    inn = _mix(inn, P["hot"], np.clip(0.30 * _ss(0.82, 1.0, U) * _ss(0.30, 1.0, absV), 0, 0.5))
    inn = _mix(inn, P["rim"], np.clip(0.32 * _ss(0.88, 1.0, absV) * _ss(0.55, 1.0, U) + 0.20 * _ss(0.955, 1.0, U), 0, 0.55))
    inn = _mix(inn, P["shadow"], np.clip(0.40 * np.exp(-(V / 0.075) ** 2) * _ss(0.15, 0.8, U) + 0.15 * tone_v, 0, 0.6))   # crease
    inn = inn * vtex
    inn = inn * (0.86 + 0.14 * np.ones_like(U)[..., None]) * (0.78 + 0.22 * depth)
    # ---- outer (back) surface: a touch lighter / cooler, silky, with pale margin
    out = _mix(P["deep"], P["back"], _ss(0.0, 0.5, U))
    out = _mix(out, P["rich"], np.clip(0.40 * _ss(0.35, 0.95, U) * (0.6 + 0.4 * n2), 0, 1))
    out = _mix(out, P["rim"], np.clip(0.42 * _ss(0.80, 1.0, absV) * _ss(0.35, 1.0, U) + 0.22 * _ss(0.93, 1.0, U), 0, 0.65))
    if whorl_k == 0:
        out = _mix(out, P["green"], 0.30 * (1.0 - _ss(0.0, 0.14, U)))     # green flush at the claw of guard petals
    out = out * (0.84 + 0.12 * vein[..., None] + 0.04 * vein2[..., None])
    return np.clip(out, 0, 1).astype(np.float32), np.clip(inn, 0, 1).astype(np.float32)


def generate_rose_petal(center, basis, whorl_idx, azimuth, scale, max_openness, y_lift,
                        wire_t0, wire_t1, surf_t0, surf_t1, bloom_t0, bloom_t1,
                        rng_seed=100, dof_layer="mid", head_nod_phase=0.0, tone=0.0, K=14, rb_shift=0.0, zoff=0.0):
    """One rose petal (whorl 0..4), pre-solved at K opening poses (continuous, no popping)."""
    rng = np.random.RandomState(rng_seed)
    spec = dict(ROSE_WHORLS[whorl_idx])
    spec["az"] = azimuth
    spec["S"] = scale
    spec["rb"] = spec["rb"] + rb_shift
    spec["y0"] = spec["y0"] + y_lift
    lo, hi = spec["flare"]
    spec["L"] = spec["L"] * rng.uniform(0.95, 1.05)
    rnd = dict(flare=rng.uniform(lo, hi), az_jit=rng.uniform(-0.06, 0.06), lean_az=rng.uniform(-0.20, 0.20),
               wid=rng.uniform(0.95, 1.06), cup=rng.uniform(0.85, 1.12), skew=rng.uniform(-0.12, 0.12),
               ruf=rng.uniform(0.7, 1.35), ph=rng.uniform(0.0, 6.28, size=3), roll=rng.uniform(0.6, 1.5),
               und=rng.uniform(0.5, 1.4), twist=rng.uniform(-0.20, 0.20))
    Nu, Nv = spec["nu"], spec["nv"]
    Kk = 1 if max_openness <= 0.001 else K
    states = []
    for k in range(Kk):
        o = 0.0 if Kk == 1 else max_openness * k / (Kk - 1)
        P_loc, U, V = rose_petal_local(spec, o, rnd, Nu, Nv)
        states.append(P_loc)
    P_loc_states = np.stack(states, axis=0)
    ph8 = rng.uniform(0.0, 6.28, size=8)
    C_out, C_in = rose_colors(U, V, whorl_idx, ph8, tone)
    Pc = P_loc_states[0]
    i, j = Nu // 2, Nv // 2
    nrm = np.cross(Pc[i, j + 1] - Pc[i, j], Pc[i + 1, j] - Pc[i, j])
    radial = np.array([math.cos(azimuth), 0.0, math.sin(azimuth)], dtype=np.float32)
    if float(np.dot(nrm, radial)) < 0.0:
        P_loc_states = P_loc_states[:, :, ::-1]
        C_out = C_out[:, ::-1]; C_in = C_in[:, ::-1]
    P_states = center + P_loc_states @ basis.T
    C = np.concatenate([C_out, C_in], axis=-1)
    el = BotanicalElement(
        kind="petal", P=P_states[-1], P_states=P_states, C=C,
        wire_t0=wire_t0, wire_t1=wire_t1, surf_t0=surf_t0, surf_t1=surf_t1,
        bloom_t0=bloom_t0 if Kk > 1 else 1.0e9, bloom_t1=bloom_t1 if Kk > 1 else 1.0e9 + 1.0,
        extra_wire_t0=(bloom_t0 - 0.2) if Kk > 1 else None, extra_wire_t1=bloom_t1 if Kk > 1 else None,
        sss_strength=0.30, spec_strength=0.10, shininess=18.0,
        wire_color=(0.20, 0.20, 0.80), wire_stride_u=6, wire_stride_v=6,
        anchor=center, scale_t0=surf_t0, scale_t1=surf_t1 + 0.5, scale_init=0.35,
        dof_layer=dof_layer, head_nod_phase=head_nod_phase)
    # BUG FIX (v3.0.1): the shader keys velvet sheen + scarlet SSS tint on material == "petal"; this was never set,
    # so petals were being lit with the tulip's cool-blue SSS tint and no velvet lobe.
    el.material = "petal"
    # Painter's-sort aid.  Same-whorl petals overlap at nearly identical depth (~0.002), far below the quad size, so per-quad
    # depth sorting produces sawtooth intersections.  When a head faces the camera, petals are therefore drawn as units in
    # spiral order (inner on top); `zoff` is that rank offset (world units, negative = nearer).  Fades out for profile heads.
    el.zoff = float(zoff)
    el.head_axis = basis[:, 1].astype(np.float32).copy()
    el.head_center = (center + 0.12 * scale * basis[:, 1]).astype(np.float32)
    return el


def rose_head_phyllotaxis(base_rot):
    """List of (whorl_idx, azimuth, y_lift, rb_shift) for the ~30 petals: golden-angle spiral, outer first,
    each petal slightly inside (smaller rb) its predecessor so overlap order is always outer->inner."""
    out = []
    k = 0
    n_tot = ROSE_PETALS_PER_HEAD
    for wi, w in enumerate(ROSE_WHORLS):
        for m in range(w["n"]):
            az = base_rot + k * 2.399963   # 137.5 deg
            # nesting radius decreases MONOTONICALLY along the global spiral index k (every petal sits strictly inside
            # its predecessors, also across whorl boundaries) -> no interpenetration, clean outer->inner overlap order.
            rb_k = 0.062 - 0.0480 * (k / float(n_tot - 1)) ** 0.9
            out.append((wi, az, 0.0, rb_k - w["rb"]))
            k += 1
    return out

# ============================================================================
# ROSE FOLIAGE: stems (+thorns), sepals, compound serrated leaves
# ============================================================================
STEM_PAL = dict(base=np.array([0.30, 0.38, 0.10], np.float32), mid=np.array([0.44, 0.56, 0.16], np.float32),
                top=np.array([0.55, 0.68, 0.22], np.float32), brown=np.array([0.46, 0.20, 0.10], np.float32))


def generate_rose_stem(p0, p1, p2, p3, r_base, r_tip, Nu, Nv, wire_t0, wire_t1, surf_t0, surf_t1,
                       rng_seed=42, dof_layer="mid", cap_radius=None, cap_len=0.0):
    """Smooth yellow-green rose stem: Bezier + Bishop frame, node swellings, red-brown tint near the base,
    optional hip (receptacle) bulb closing in a dome inside the calyx."""
    rs = np.random.RandomState(rng_seed)
    u = np.linspace(0.0, 1.0, Nu, dtype=np.float32)
    pos, T = eval_cubic_bezier(p0, p1, p2, p3, u)
    T = normalize_v3(T)
    N1, N2 = compute_bishop_frame(T)
    theta = np.linspace(0.0, 2.0 * math.pi, Nv, dtype=np.float32)
    P = np.zeros((Nu, Nv, 3), np.float32)
    C = np.zeros((Nu, Nv, 3), np.float32)
    seg = np.linalg.norm(np.diff(pos, axis=0), axis=1)
    s_cum = np.concatenate([[0.0], np.cumsum(seg)])
    path_len = float(s_cum[-1])
    c_hip = np.array([0.40, 0.52, 0.15], np.float32)
    node_u = np.sort(rs.uniform(0.18, 0.82, size=2))
    for i in range(Nu):
        ui = u[i]
        swell = 1.0 + 0.16 * smoothstep(0.85, 0.98, ui) * (1.0 - smoothstep(0.98, 1.0, ui))
        for nu_ in node_u:
            swell += 0.07 * math.exp(-((ui - nu_) / 0.025) ** 2)
        r = (r_base * (1.0 - ui) + r_tip * ui) * swell
        cap_w = 0.0
        if cap_radius is not None:
            d_end = path_len - float(s_cum[i])
            dome = 0.30 * cap_len
            if d_end < dome:
                r = cap_radius * math.sqrt(max(0.0, 1.0 - ((dome - d_end) / dome) ** 2)); cap_w = 1.0
            else:
                cap_w = float(smoothstep(cap_len, dome, d_end))
                r = r + (cap_radius - r) * cap_w
        P[i] = pos[i] + r * (np.cos(theta)[:, None] * N1[i] + np.sin(theta)[:, None] * N2[i])
        col = (1 - ui / 0.5) * STEM_PAL["base"] + (ui / 0.5) * STEM_PAL["mid"] if ui < 0.5 else \
              (1 - (ui - 0.5) / 0.5) * STEM_PAL["mid"] + ((ui - 0.5) / 0.5) * STEM_PAL["top"]
        col = col * (1 - 0.35 * (1 - ui) ** 2) + STEM_PAL["brown"] * 0.35 * (1 - ui) ** 2        # red-brown at the base
        sheen = 0.96 + 0.06 * np.cos(theta)[:, None]
        C[i] = col * sheen
        if cap_w > 0.0:
            C[i] = C[i] * (1 - 0.5 * cap_w) + c_hip * 0.5 * cap_w
    el = BotanicalElement(kind="stem", P=P, C=C, wire_t0=wire_t0, wire_t1=wire_t1, surf_t0=surf_t0, surf_t1=surf_t1,
                          sss_strength=0.20, spec_strength=0.34, shininess=30.0, wire_color=(0.20, 0.55, 0.30),
                          wire_stride_u=5, wire_stride_v=4, dof_layer=dof_layer)
    el.material = "stem"
    return el, pos, T


def _inv_smootherstep(y, iters=30):
    lo, hi = 0.0, 1.0
    for _ in range(iters):
        m = 0.5 * (lo + hi)
        v = m * m * m * (m * (m * 6 - 15) + 10)
        if v < y: lo = m
        else: hi = m
    return 0.5 * (lo + hi)


def generate_rose_thorns(pos, T, r_base, r_tip, s_t0, s_t1, rng_seed, dof_layer, n=5, u_range=(0.12, 0.80), size=1.0):
    """Sparse hooked red-brown prickles along a stem. Each grows when the stem surface passes its position."""
    rs = np.random.RandomState(rng_seed)
    out = []
    N1, N2 = compute_bishop_frame(T)
    us = np.sort(rs.uniform(u_range[0], u_range[1], size=n))
    for k, uu in enumerate(us):
        i = int(uu * (len(pos) - 1))
        a = rs.uniform(0, 2 * math.pi)
        outw = math.cos(a) * N1[i] + math.sin(a) * N2[i]
        r = r_base * (1 - uu) + r_tip * uu
        base = pos[i] + outw * (r * 0.9)
        axis = normalize_v3(outw * 0.85 - T[i] * 0.35)
        L = 0.060 * size * rs.uniform(0.8, 1.2); rb = 0.016 * size * rs.uniform(0.85, 1.15)
        Nu, Nv = 7, 7
        uu_ = np.linspace(0, 1, Nu, dtype=np.float32)
        th = np.linspace(0, 2 * math.pi, Nv, dtype=np.float32)
        s1 = normalize_v3(np.cross(axis, T[i])); s2 = normalize_v3(np.cross(axis, s1))
        P = np.zeros((Nu, Nv, 3), np.float32)
        hook = -T[i]
        for ii, w in enumerate(uu_):
            c = base + axis * (L * w) + hook * (0.35 * L * w * w)           # hooked, curving toward the base
            rad = rb * (1.0 - w) ** 0.85 + 0.0008
            P[ii] = c + rad * (np.cos(th)[:, None] * s1 + np.sin(th)[:, None] * s2)
        col_b = np.array([0.50, 0.18, 0.10], np.float32); col_t = np.array([0.30, 0.07, 0.05], np.float32)
        C = np.zeros((Nu, Nv, 3), np.float32)
        for ii, w in enumerate(uu_):
            C[ii] = col_b * (1 - w) + col_t * w
        tg = s_t0 + (s_t1 - s_t0) * _inv_smootherstep(float(uu)) + 0.15
        el = BotanicalElement(kind="stem", P=P, C=C, wire_t0=tg + 9.0, wire_t1=tg + 9.5, surf_t0=tg, surf_t1=tg + 0.5,
                              sss_strength=0.1, spec_strength=0.30, shininess=26.0, anchor=base,
                              scale_t0=tg, scale_t1=tg + 0.5, scale_init=0.2, dof_layer=dof_layer)
        el.material = "stem"
        out.append(el)
    return out


SEPAL = dict(L=0.46, wmax=0.052, rb=0.038, y0=-0.095, cb=(0.30, 0.20, 0.06), ob=(1.30, 2.05, 2.55),
             curl=0.30, alpha_o=(0.55, 0.35, 0.25), ruf=0.006, flare=(0.9, 1.1), layer_k=0)


def generate_rose_sepal(center, basis, azimuth, scale, max_open, appendage, wire_t0, wire_t1, surf_t0, surf_t1,
                        bloom_t0, bloom_t1, rng_seed=700, dof_layer="mid", head_nod_phase=0.0, K=14):
    """Green sepal: starts wrapping the bud, curls back and down as the rose opens."""
    rng = np.random.RandomState(rng_seed)
    spec = dict(SEPAL); spec["az"] = azimuth; spec["S"] = scale
    spec["L"] *= rng.uniform(0.92, 1.08)
    rnd = dict(flare=rng.uniform(0.92, 1.08), az_jit=rng.uniform(-0.05, 0.05), lean_az=rng.uniform(-0.15, 0.15),
               wid=rng.uniform(0.9, 1.1) * (1.35 if appendage else 1.0), cup=1.0, skew=rng.uniform(-0.15, 0.15),
               ruf=rng.uniform(0.6, 1.4), ph=rng.uniform(0, 6.28, size=3), roll=0.3, und=0.5, twist=rng.uniform(-0.3, 0.3))
    Nu, Nv = 26, 9
    Kk = 1 if max_open <= 0.001 else K
    states = []
    for k in range(Kk):
        o = 0.0 if Kk == 1 else max_open * k / (Kk - 1)
        P_loc, U, V = tepal_surface_local(spec, o, rnd, Nu, Nv)
        states.append(P_loc)
    Ps = np.stack(states, 0)
    Pc = Ps[0]; i, j = Nu // 2, Nv // 2
    nrm = np.cross(Pc[i, j + 1] - Pc[i, j], Pc[i + 1, j] - Pc[i, j])
    radial = np.array([math.cos(azimuth), 0, math.sin(azimuth)], np.float32)
    if float(np.dot(nrm, radial)) < 0:
        Ps = Ps[:, :, ::-1]; V = V[:, ::-1]
    # colour: green, paler/hairier edge, reddish tip, darker base
    g0 = np.array([0.20, 0.34, 0.07], np.float32); g1 = np.array([0.42, 0.56, 0.16], np.float32)
    red = np.array([0.50, 0.20, 0.08], np.float32); pale = np.array([0.66, 0.74, 0.40], np.float32)
    w1 = _ss(0.0, 0.8, U)[..., None]
    C = g0 * (1 - w1) + g1 * w1
    C = C * (1 - 0.4 * _ss(0.8, 1.0, U)[..., None]) + red * 0.4 * _ss(0.8, 1.0, U)[..., None]
    C = C * (1 - 0.45 * _ss(0.78, 1.0, np.abs(V))[..., None]) + pale * 0.45 * _ss(0.78, 1.0, np.abs(V))[..., None]
    P_states = center + Ps @ basis.T
    el = BotanicalElement(kind="petal", P=P_states[-1], P_states=P_states, C=C.astype(np.float32),
                          wire_t0=wire_t0, wire_t1=wire_t1, surf_t0=surf_t0, surf_t1=surf_t1,
                          bloom_t0=bloom_t0 if Kk > 1 else 1e9, bloom_t1=bloom_t1 if Kk > 1 else 1e9 + 1,
                          sss_strength=0.15, spec_strength=0.18, shininess=22.0,
                          wire_color=(0.20, 0.55, 0.30), wire_stride_u=5, wire_stride_v=3,
                          anchor=center, scale_t0=surf_t0, scale_t1=surf_t1 + 0.5, scale_init=0.35,
                          dof_layer=dof_layer, head_nod_phase=head_nod_phase)
    el.material = "sepal"
    el.zoff = SEPAL_ZOFF * scale          # behind the petals of its own head when that head faces the camera
    el.head_axis = basis[:, 1].astype(np.float32).copy()
    el.head_center = (center + 0.12 * scale * basis[:, 1]).astype(np.float32)
    return el


LEAF_PAL = dict(dark=np.array([0.040, 0.115, 0.030], np.float32), mid=np.array([0.085, 0.210, 0.048], np.float32),
                lit=np.array([0.20, 0.340, 0.090], np.float32), bronze=np.array([0.34, 0.130, 0.060], np.float32),
                under=np.array([0.26, 0.400, 0.150], np.float32), vein=np.array([0.34, 0.480, 0.190], np.float32))


def _leaflet_surface(origin, fwd, up_hint, length, width, cup, droop, teeth=8, Nu=44, Nv=21):
    """Ovate, pointed, serrated, cupped leaflet. Returns P (Nu,Nv,3), U, V with normal pointing 'up'."""
    fwd = normalize_v3(fwd)
    side = normalize_v3(np.cross(fwd, up_hint))
    nrm = normalize_v3(np.cross(side, fwd))          # points toward up_hint
    u = np.linspace(0, 1, Nu, dtype=np.float32); v = np.linspace(-1, 1, Nv, dtype=np.float32)
    U, V = np.meshgrid(u, v, indexing="ij")
    prof = np.maximum(np.sin(math.pi * np.clip(U, 0, 1) ** 0.72), 0.0) ** 0.80 * (1.0 - 0.18 * U)
    tooth = ((U * teeth) % 1.0)
    serr = 1.0 + 0.085 * (tooth - 0.5) * _ss(0.06, 0.2, U) * (1.0 - _ss(0.9, 1.0, U))
    w = width * prof * serr
    x = V * w
    y = length * U
    z = -cup * (V ** 2) * width * 0.9 * (0.4 + 0.6 * np.sin(math.pi * U)) - droop * length * U ** 2 + 0.012 * np.abs(V) * width
    # undulating margin
    z = z + 0.010 * width * (np.abs(V) ** 3) * np.sin(U * 17.0)
    P = origin + x[..., None] * side + y[..., None] * fwd + z[..., None] * nrm
    return P.astype(np.float32), U, V


def _leaflet_colors(U, V, ph, young=0.0):
    L = LEAF_PAL
    absV = np.abs(V)
    base = L["dark"] * (1 - _ss(0.0, 0.7, U))[..., None] + L["mid"] * _ss(0.0, 0.7, U)[..., None]
    base = base * (1 - 0.35 * _ss(0.2, 0.9, absV)[..., None]) + L["lit"] * 0.35 * _ss(0.2, 0.9, absV)[..., None] * 0.7
    # gloss gradient: lit yellow-green toward the tip / one side
    base = base + (L["lit"] - L["mid"]) * (0.30 * _ss(0.4, 1.0, U) * (0.5 + 0.5 * np.sin(V * 2.0 + ph)))[..., None]
    # midrib and secondary veins (pinnate, sweeping toward the tip)
    mid = np.exp(-(V / 0.045) ** 2)
    sec = 0.5 + 0.5 * np.cos((U * 8.5 - absV * 1.6) * 2 * math.pi)
    vein = np.clip(0.55 * mid + 0.13 * (sec ** 6) * _ss(0.05, 0.3, absV) * (1 - _ss(0.8, 1.0, absV)), 0, 0.7)
    base = base * (1 - vein[..., None]) + L["vein"] * vein[..., None] * 0.9
    # red-bronze tint on edge / young growth
    br = np.clip(0.55 * _ss(0.80, 1.0, absV) + 0.25 * _ss(0.9, 1.0, U) + 0.5 * young, 0, 0.8)
    base = base * (1 - br[..., None]) + L["bronze"] * br[..., None]
    under = L["under"] * (0.80 + 0.2 * np.ones_like(U)[..., None])
    under = under * (1 - 0.5 * vein[..., None]) + L["vein"] * 0.5 * vein[..., None]
    return np.clip(np.concatenate([base, under], -1), 0, 1).astype(np.float32)


def generate_rose_leaf(origin, direction, length, width, azimuth, tilt, wire_t0, wire_t1, surf_t0, surf_t1,
                       rng_seed=200, dof_layer="mid", n_leaflets=5):
    """Compound pinnate rose leaf: petiole/rachis + 3 or 5 serrated leaflets (terminal + pairs) + 2 stipules.
    Returns list of elements (rachis tube, leaflets, stipules) that grow together from `origin`."""
    rs = np.random.RandomState(rng_seed)
    els = []
    # leaf frame: outward direction (azimuth around the stem tangent) and tilt away from the stem
    base_dir = normalize_v3(direction)
    basis = build_basis_from_dir(base_dir)
    outward = (basis @ np.array([math.cos(azimuth), 0.0, math.sin(azimuth)], np.float32))
    out_dir = normalize_v3(outward * math.sin(tilt + 0.55) + base_dir * math.cos(tilt + 0.55))
    up_hint = np.array([0.0, 1.0, 0.0], np.float32)
    # rachis curve (arching outward then drooping)
    Lr = 0.62 * length
    q0 = origin
    q1 = origin + out_dir * (0.35 * Lr) + np.array([0, 0.05 * Lr, 0], np.float32)
    q2 = origin + out_dir * (0.80 * Lr) + np.array([0, 0.10 * Lr, 0], np.float32)
    q3 = origin + out_dir * Lr + np.array([0, 0.03 * Lr, 0], np.float32)
    rach, rtan = None, None
    el_r, rpos, rtan = generate_rose_stem(q0, q1, q2, q3, 0.011, 0.0055, 20, 7, wire_t0, wire_t1, surf_t0, surf_t1,
                                          rng_seed=rng_seed, dof_layer=dof_layer)
    el_r.anchor = origin; el_r.scale_t0 = surf_t0; el_r.scale_t1 = surf_t1 + 0.9; el_r.scale_init = 0.30
    el_r.kind = "leaf"
    els.append(el_r)
    # leaflet layout
    if n_leaflets == 5:
        slots = [(0.42, +1, 0.62), (0.42, -1, 0.62), (0.70, +1, 0.78), (0.70, -1, 0.78), (1.0, 0, 1.0)]
    else:
        slots = [(0.70, +1, 0.78), (0.70, -1, 0.78), (1.0, 0, 1.0)]
    for si, (frac, sd, sz) in enumerate(slots):
        k = int(frac * (len(rpos) - 1))
        o = rpos[k]
        tdir = rtan[k]
        side_v = normalize_v3(np.cross(tdir, up_hint))
        if sd == 0:
            fwd = normalize_v3(tdir + np.array([0, 0.05, 0], np.float32)); lf_len = length * 0.42 * sz
        else:
            fwd = normalize_v3(tdir * 0.45 + side_v * (0.9 * sd) + np.array([0, 0.05, 0], np.float32)); lf_len = length * 0.38 * sz
        lf_w = width * (0.5 * (0.85 + 0.3 * rs.rand())) * (1.0 if sd == 0 else 0.93) * sz * 1.95
        # short petiolule
        o2 = o + fwd * 0.02
        P, U, V = _leaflet_surface(o2, fwd, up_hint, lf_len, lf_w, cup=0.45 + 0.2 * rs.rand(), droop=0.04 + 0.08 * rs.rand(),
                                   teeth=7 + int(rs.randint(0, 3)))
        # ensure upper-surface normal faces world-up (colour channels: [upper | under])
        i, j = P.shape[0] // 2, P.shape[1] // 2
        nn = np.cross(P[i, j + 1] - P[i, j], P[i + 1, j] - P[i, j])
        if nn[1] < 0:
            P = P[:, ::-1]; V = V[:, ::-1]
        C = _leaflet_colors(U, V, rs.uniform(0, 6.28), young=0.35 if surf_t0 > 3.0 else 0.15)
        el = BotanicalElement(kind="leaf", P=P, C=C, wire_t0=wire_t0, wire_t1=wire_t1, surf_t0=surf_t0 + 0.2 + 0.05 * si,
                              surf_t1=surf_t1 + 0.4, bloom_t0=surf_t0, bloom_t1=surf_t1 + 1.2,
                              sss_strength=0.20, spec_strength=0.52, shininess=40.0,
                              wire_color=(0.22, 0.58, 0.30), wire_stride_u=6, wire_stride_v=4,
                              anchor=origin, scale_t0=surf_t0, scale_t1=surf_t1 + 0.9, scale_init=0.30, dof_layer=dof_layer)
        el.material = "leaf"
        els.append(el)
    # stipules: tiny paired slivers hugging the stem at the petiole base
    for sd in (-1, 1):
        side_v = normalize_v3(np.cross(rtan[0], up_hint))
        fwd = normalize_v3(base_dir * 0.8 + side_v * 0.5 * sd + out_dir * 0.3)
        P, U, V = _leaflet_surface(origin, fwd, up_hint, 0.10 * length, 0.022, cup=0.2, droop=0.05, teeth=3, Nu=10, Nv=5)
        C = _leaflet_colors(U, V, 0.0)
        el = BotanicalElement(kind="leaf", P=P, C=C, wire_t0=wire_t0, wire_t1=wire_t1, surf_t0=surf_t0 + 0.1, surf_t1=surf_t1 + 0.4,
                              sss_strength=0.2, spec_strength=0.25, shininess=26.0, anchor=origin,
                              scale_t0=surf_t0, scale_t1=surf_t1 + 0.9, scale_init=0.30, dof_layer=dof_layer)
        el.material = "leaf"
        els.append(el)
    return els

# ============================================================================
# SATIN RIBBON: band around the real bundle, knot, two bow loops, two swallow-tail tails
# ============================================================================
RIBBON_Y = -1.40
TAILS = 1.18           # tail length scale (independent of BOW so the tails stay inside the unchanged end-frame camera)
BOW = 1.95             # bow / band scale relative to the base design           # height of the band (below the leaves' upper junctions, inside the lower third of the frame)
RIBBON_T = dict(band=(13.4, 14.9), knot=(14.4, 15.5), loops=(14.8, 16.1), tails=(15.2, 17.3))


def _ribbon_element(P, C, t_surf, t_scale=None, anchor=None, overshoot=0.0, flutter=0.0, dof="mid", wire=None):
    el = BotanicalElement(kind="ribbon", P=P.astype(np.float32), C=np.clip(C, 0, 1).astype(np.float32),
                          wire_t0=(wire or (t_surf[0] - 0.2, t_surf[0] + 0.8))[0], wire_t1=(wire or (t_surf[0] - 0.2, t_surf[0] + 0.8))[1],
                          surf_t0=t_surf[0], surf_t1=t_surf[1], sss_strength=0.10, spec_strength=0.5, shininess=60.0,
                          wire_color=(0.20, 0.20, 0.75), wire_stride_u=6, wire_stride_v=2,
                          anchor=anchor, scale_t0=(t_scale or t_surf)[0] if anchor is not None else None,
                          scale_t1=(t_scale or t_surf)[1] if anchor is not None else None, scale_init=0.25,
                          dof_layer=dof)
    el.material = "satin"
    el.overshoot = overshoot
    el.flutter = flutter
    return el


def _satin_colors(Nu, Nv, fold=None):
    v = np.linspace(-1, 1, Nv, dtype=np.float32)[None, :]
    u = np.linspace(0, 1, Nu, dtype=np.float32)[:, None]
    deep = np.array([0.46, 0.000, 0.060], np.float32); mid = np.array([0.70, 0.015, 0.100], np.float32)
    lite = np.array([0.88, 0.060, 0.150], np.float32)
    w = (0.55 + 0.25 * np.cos(v * 2.2))[..., None] * np.ones((Nu, 1, 1), np.float32)
    C = deep * (1 - w) + mid * w
    edge = (np.abs(v) ** 6)[..., None] * np.ones((Nu, 1, 1), np.float32)
    C = C * (1 - 0.35 * edge) + lite * 0.35 * edge
    if fold is not None:
        C = C * (1 - 0.35 * fold[..., None])
    return C.astype(np.float32)


def build_ribbon(stem_data):
    els = []
    # --- measure the bundle at the ribbon height from the actual stem centre-lines
    pts, rads = [], []
    for pos_seq, tan_seq, s in stem_data:
        ys = pos_seq[:, 1]
        k = int(np.argmax(ys >= RIBBON_Y)) if np.any(ys >= RIBBON_Y) else None
        if k is None or k == 0:
            continue
        f = (RIBBON_Y - ys[k - 1]) / max(1e-6, ys[k] - ys[k - 1])
        p = pos_seq[k - 1] * (1 - f) + pos_seq[k] * f
        u = (k - 1 + f) / (len(pos_seq) - 1)
        pts.append(p); rads.append((s["r_base"] * 1.05 * (1 - u) + s["r_tip"] * u) * 1.12)
    pts = np.array(pts, np.float32); rads = np.array(rads, np.float32)
    c = pts.mean(axis=0)
    Nu, Nv = 110, 7
    th = np.linspace(0, 1, Nu, dtype=np.float32)
    ang0 = math.pi / 2 + 0.30
    span = 2 * math.pi - 0.62
    angs = ang0 + span * th
    # support function of the bundle (convex hull offset): the band hugs the outermost stems
    h = np.zeros(Nu, np.float32)
    for i, a in enumerate(angs):
        d = np.array([math.cos(a), 0.0, math.sin(a)], np.float32)
        h[i] = np.max((pts - c) @ d + rads)
    h = cv2.GaussianBlur(h.reshape(-1, 1), (1, 9), 0).reshape(-1)    # smooth
    width = 0.17 * BOW
    vv = np.linspace(-1, 1, Nv, dtype=np.float32)
    P = np.zeros((Nu, Nv, 3), np.float32)
    for i, a in enumerate(angs):
        d = np.array([math.cos(a), 0.0, math.sin(a)], np.float32)
        rr = h[i] + 0.016 + 0.006 * (1 - vv ** 2)            # slightly puffed satin
        P[i] = c[None, :] + d[None, :] * rr[:, None] + np.array([0, 1, 0], np.float32)[None, :] * (vv[:, None] * width * 0.5 + 0.012 * th[i])
    bundle_c = c.copy()
    front = np.array([0.0, 0.0, 1.0], np.float32)
    ak = math.pi / 2 - 0.30                       # knot sits a little to the open side of the bundle front
    front = np.array([math.cos(ak), 0.0, math.sin(ak)], np.float32)
    h_front = float(np.max((pts - c) @ front + rads))
    els.append(_ribbon_element(P, _satin_colors(Nu, Nv), RIBBON_T["band"], wire=(13.2, 14.0)))

    # --- knot: small puffed patch at the front
    K = c + front * (h_front + 0.026) + np.array([0, 0.012 * 1.0, 0], np.float32)
    up = np.array([0, 1.0, 0], np.float32); side = normalize_v3(np.cross(up, front))
    Nk = 25
    a = np.linspace(-1, 1, Nk, dtype=np.float32)
    A_, B_ = np.meshgrid(a, a, indexing="ij")
    bulge = 0.045 * (1 - A_ ** 2) ** 0.8 * (1 - 0.6 * B_ ** 2) ** 0.8
    Pk = K + (A_ * 0.062 * BOW)[..., None] * side + (B_ * 0.092 * BOW)[..., None] * up + (bulge * BOW - 0.012)[..., None] * front
    fold = (np.abs(A_) ** 2) * 0.6
    els[-1].zextra = 0.0
    knot_el = _ribbon_element(Pk, _satin_colors(Nk, Nk, fold), RIBBON_T["knot"], t_scale=RIBBON_T["knot"], anchor=K,
                              overshoot=0.10, wire=(14.0, 14.5))
    knot_el.zextra = 0.09
    els.append(knot_el)

    # --- two bow loops (teardrop annular bands, bulging toward the viewer, tilted up a little)
    Nl, Nw = 64, 9
    t = np.linspace(0, 1, Nl, dtype=np.float32)
    ang = 2 * math.pi * t
    for sgn, tilt, Lx, Ly, tag in ((-1, 0.30, 0.31 * BOW, 0.150 * BOW, 0), (+1, 0.18, 0.28 * BOW, 0.135 * BOW, 1)):
        xe = Lx * (1 - np.cos(ang)) / 2
        ye = Ly * np.sin(ang) * (0.30 + 0.70 * xe / Lx)
        outer = np.stack([sgn * xe, ye], -1)
        ctr = np.array([sgn * Lx * 0.55, 0.0], np.float32)
        to_c = ctr[None, :] - outer
        to_c = to_c / np.maximum(np.linalg.norm(to_c, axis=1, keepdims=True), 1e-5)
        wband = 0.085 * BOW * (0.5 + 0.5 * np.sin(math.pi * np.clip(xe / Lx, 0, 1)) ** 0.5)[:, None]
        inner = outer + to_c * wband
        vs = np.linspace(0, 1, Nw, dtype=np.float32)
        P2 = outer[:, None, :] * (1 - vs[None, :, None]) + inner[:, None, :] * vs[None, :, None]       # (Nl,Nw,2)
        zb = BOW * (0.050 * np.sin(ang / 2)[:, None] + 0.030 * (vs[None, :] - 0.5) * np.cos(ang)[:, None]) + 0.012
        ct, st = math.cos(tilt), math.sin(tilt)
        x3 = P2[..., 0]
        y3 = P2[..., 1] * ct + zb * 0.0 + (np.abs(P2[..., 0]) * st * 0.35)
        z3 = zb + P2[..., 1] * st * 0.25
        Pl = K + x3[..., None] * side + y3[..., None] * up + z3[..., None] * front + np.array([0, 0.02, 0.01], np.float32)
        foldl = 0.5 * (1 - np.sin(ang / 2))[:, None] * np.ones((1, Nw), np.float32)
        loop_el = _ribbon_element(Pl, _satin_colors(Nl, Nw, foldl), (RIBBON_T["loops"][0] + 0.12 * tag, RIBBON_T["loops"][1] + 0.12 * tag),
                                  t_scale=(RIBBON_T["loops"][0] + 0.12 * tag, RIBBON_T["loops"][1] + 0.12 * tag), anchor=K,
                                  overshoot=0.14, flutter=0.010, wire=(14.4, 15.0))
        loop_el.zextra = 0.05
        els.append(loop_el)

    # --- two long tails with swallow-tail cut, gravity arcs, twist
    Nt, Nw = 72, 9
    for sgn, Lt, spread, tag in ((-1, 0.62 * TAILS, 0.20 * BOW, 0), (+1, 0.76 * TAILS, 0.26 * BOW, 1)):
        p0 = K + front * 0.022 + np.array([sgn * 0.02, -0.06, 0], np.float32)
        p1 = p0 + np.array([sgn * 0.10, -0.16, 0.10], np.float32)
        p2 = p0 + np.array([sgn * (spread + 0.04), -0.50 * Lt, 0.14], np.float32)
        p3 = p0 + np.array([sgn * (spread * 0.55), -Lt, 0.09 + 0.03 * tag], np.float32)
        uu = np.linspace(0, 1, Nt, dtype=np.float32)
        cp, ctan = eval_cubic_bezier(p0, p1, p2, p3, uu)
        ctan = normalize_v3(ctan)
        vw = np.linspace(-1, 1, Nw, dtype=np.float32)
        Pt = np.zeros((Nt, Nw, 3), np.float32)
        wid = 0.082 * BOW * (0.92 + 0.08 * np.cos(uu * 5.0))
        for i in range(Nt):
            tw = 0.55 * math.sin(uu[i] * math.pi * 1.4 + tag) * (0.3 + uu[i])
            wd0 = np.cross(ctan[i], front)
            if np.linalg.norm(wd0) < 1e-4:
                wd0 = side.copy()
            wd0 = normalize_v3(wd0)
            nd0 = normalize_v3(np.cross(wd0, ctan[i]))
            wd = wd0 * math.cos(tw) + nd0 * math.sin(tw)
            Pt[i] = cp[i][None, :] + wd[None, :] * (vw[:, None] * wid[i] * 0.5)
        # swallow-tail: centre of the end is cut back; edges keep their length
        for j, vj in enumerate(vw):
            lim = 1.0 - 0.10 * (1.0 - abs(vj))
            ur = np.minimum(uu / max(lim, 1e-3), 1.0) * lim if False else None
        Pt2 = Pt.copy()
        for j, vj in enumerate(vw):
            lim = 1.0 - 0.11 * (1.0 - abs(vj))
            src = np.clip(uu * lim, 0, 1) * (Nt - 1)
            i0 = np.floor(src).astype(int); i1 = np.minimum(i0 + 1, Nt - 1); f = (src - i0)[:, None]
            Pt2[:, j] = Pt[i0, j] * (1 - f) + Pt[i1, j] * f
        Cfold = (0.25 + 0.25 * np.sin(uu * 9 + tag))[:, None] * np.ones((1, Nw), np.float32) * 0.6
        els.append(_ribbon_element(Pt2, _satin_colors(Nt, Nw, Cfold), (RIBBON_T["tails"][0] + 0.25 * tag, RIBBON_T["tails"][1] + 0.25 * tag),
                                   anchor=None, flutter=0.016 + 0.006 * tag, wire=(14.8, 15.6)))
    return els

# ============================================================================
# DRIFTING ROSE PETAL TEMPLATE (FINAL REVEAL)
# ============================================================================
ROSE_HEAD_SCALE = 0.92
ROSE_RUF = float(os.environ.get('ROSE_RUF', '1.0'))   # margin-ruffle amplitude multiplier (look-dev knob)
PETAL_ZRANGE = 0.09    # half-range of the per-petal rank offset across one head (world units per unit head scale)
SEPAL_ZOFF = 0.20      # sepals are drawn behind the petals of their own head when it faces the camera
DEW_ENABLED = True
HEAD_REGISTRY = []


def build_drifting_petals_template():
    Nu, Nv = 26, 21
    u = np.linspace(0.0, 1.0, Nu, dtype=np.float32)
    v = np.linspace(-1.0, 1.0, Nv, dtype=np.float32)
    U, V = np.meshgrid(u, v, indexing='ij')
    length = 0.34
    w_edge = 0.20 * rose_petal_planform({"wmax": 1.0}, U) * (1.0 - 0.10 * (V ** 2)) * V
    cup = -0.040 * (V ** 2) * np.sin(math.pi * U) + 0.05 * U ** 2 + 0.010 * (np.abs(V) ** 2) * U * np.sin(U * 15.0 + V * 2.0)
    P = np.stack([w_edge, length * U, cup], axis=-1)
    C_out, C_in = rose_colors(U, V, 1, np.array([0.7, 2.1, 3.3, 4.4, 1.2, 5.1, 0.0, 0.0]), 0.0)
    C = np.concatenate([C_in, C_out], axis=-1)
    rng = np.random.RandomState(88)
    specs = []
    for i in range(28):
        specs.append({
            "start_pos": np.array([rng.uniform(-0.70, 0.80), rng.uniform(-0.90, 1.40), rng.uniform(-0.45, 0.60)], dtype=np.float32),
            "vel": np.array([rng.uniform(-0.06, 0.08), rng.uniform(-0.16, -0.07), rng.uniform(-0.05, 0.06)], dtype=np.float32),
            "scale": rng.uniform(0.65, 1.10),
            "rot_rates": np.array([rng.uniform(0.4, 1.1), rng.uniform(0.5, 1.3), rng.uniform(0.4, 1.0)]),
            "rot_phases": np.array([rng.uniform(0, 6.28), rng.uniform(0, 6.28), rng.uniform(0, 6.28)]),
            "t_spawn": 13.0 + rng.uniform(0.0, 3.2),
            "dof": "fg" if (i % 7 == 0) else ("bg" if (i % 5 == 0) else "mid")})
    return P, C, specs


DRIFT_P_BASE, DRIFT_C_BASE, DRIFT_SPECS = build_drifting_petals_template()


# ============================================================================
# COMPLETE RED ROSE SCENE ASSEMBLY
# ============================================================================
def build_rose_scene():
    """
    Construct the complete red-rose bouquet: 14 stems (thorned), 28 compound leaves, 18 rose heads
    (15 blooms + 3 pointed buds), satin ribbon. Same stem layout, head placement logic and timeline as the tulip scene.
    """
    global HEAD_REGISTRY
    HEAD_REGISTRY = []
    elements = []

    base_origin = np.array([-0.45, -2.15, -0.05], dtype=np.float32)

    # Stems: 9 stems with curved peduncle neck Beziers
    stems_spec = [
        # Stem 0: Primary Center Stem (Hero 1)
        {
            "p0": base_origin + np.array([0.02, 0.0, 0.0]),
            "p1": base_origin + np.array([0.12, 1.15, 0.10]),
            "p2": np.array([-0.05, -0.15, 0.16], dtype=np.float32),
            "p3": np.array([0.12, 0.70, 0.18], dtype=np.float32),
            "r_base": 0.052, "r_tip": 0.026,
            "wire_t0": 0.0, "wire_t1": 1.8, "surf_t0": 0.35, "surf_t1": 2.5,
            "dof": "mid", "seed": 11
        },
        # Stem 1: Lower-Center Hero Companion (Hero 2)
        {
            "p0": base_origin + np.array([-0.04, 0.0, 0.04]),
            "p1": base_origin + np.array([-0.18, 0.95, 0.14]),
            "p2": np.array([-0.36, -0.55, 0.22], dtype=np.float32),
            "p3": np.array([-0.24, 0.14, 0.26], dtype=np.float32),
            "r_base": 0.050, "r_tip": 0.026,
            "wire_t0": 0.3, "wire_t1": 2.0, "surf_t0": 0.65, "surf_t1": 2.7,
            "dof": "mid", "seed": 22
        },
        # Stem 2: Mid-Right Blossom Stem
        {
            "p0": base_origin + np.array([0.06, 0.0, -0.02]),
            "p1": base_origin + np.array([0.28, 0.88, 0.12]),
            "p2": np.array([0.38, -0.28, 0.20], dtype=np.float32),
            "p3": np.array([0.48, 0.36, 0.22], dtype=np.float32),
            "r_base": 0.048, "r_tip": 0.025,
            "wire_t0": 0.5, "wire_t1": 2.2, "surf_t0": 0.85, "surf_t1": 2.9,
            "dof": "mid", "seed": 33
        },
        # Stem 3: Lower-Left Branch Stem
        {
            "p0": base_origin + np.array([-0.08, 0.0, 0.06]),
            "p1": base_origin + np.array([-0.28, 0.72, 0.18]),
            "p2": np.array([-0.45, -0.75, 0.25], dtype=np.float32),
            "p3": np.array([-0.46, -0.28, 0.28], dtype=np.float32),
            "r_base": 0.046, "r_tip": 0.024,
            "wire_t0": 0.7, "wire_t1": 2.4, "surf_t0": 1.05, "surf_t1": 3.1,
            "dof": "mid", "seed": 44
        },
        # Stem 4: Upper-Right Crown Stem
        {
            "p0": base_origin + np.array([0.08, 0.0, -0.04]),
            "p1": base_origin + np.array([0.22, 1.35, 0.08]),
            "p2": np.array([0.26, 0.45, 0.14], dtype=np.float32),
            "p3": np.array([0.34, 1.35, 0.12], dtype=np.float32),
            "r_base": 0.046, "r_tip": 0.024,
            "wire_t0": 0.9, "wire_t1": 2.6, "surf_t0": 1.25, "surf_t1": 3.3,
            "dof": "mid", "seed": 55
        },
        # Stem 5: Upper-Left Crown Stem
        {
            "p0": base_origin + np.array([-0.02, 0.0, -0.02]),
            "p1": base_origin + np.array([-0.18, 1.25, 0.06]),
            "p2": np.array([-0.26, 0.50, 0.12], dtype=np.float32),
            "p3": np.array([-0.22, 1.18, 0.10], dtype=np.float32),
            "r_base": 0.044, "r_tip": 0.023,
            "wire_t0": 1.0, "wire_t1": 2.7, "surf_t0": 1.35, "surf_t1": 3.4,
            "dof": "mid", "seed": 66
        },
        # Stem 6: Foreground Left Specimen (dof='fg')
        {
            "p0": base_origin + np.array([-0.10, 0.0, 0.10]),
            "p1": base_origin + np.array([-0.35, 0.55, 0.25]),
            "p2": np.array([-0.52, -1.05, 0.35], dtype=np.float32),
            "p3": np.array([-0.55, -0.65, 0.40], dtype=np.float32),
            "r_base": 0.048, "r_tip": 0.025,
            "wire_t0": 1.1, "wire_t1": 2.8, "surf_t0": 1.45, "surf_t1": 3.4,
            "dof": "fg", "seed": 77
        },
        # Stem 7: Upper-Right Depth Bud Stem (Closed Bud 1, dof='mid')
        {
            "p0": base_origin + np.array([0.04, 0.0, -0.06]),
            "p1": base_origin + np.array([0.16, 1.25, 0.04]),
            "p2": np.array([0.18, 0.65, 0.08], dtype=np.float32),
            "p3": np.array([0.22, 1.45, 0.06], dtype=np.float32),
            "r_base": 0.038, "r_tip": 0.020,
            "wire_t0": 1.3, "wire_t1": 2.9, "surf_t0": 1.60, "surf_t1": 3.5,
            "dof": "mid", "seed": 88
        },
        # Stem 8: Background Depth Stem (Closed Bud 2, dof='bg')
        {
            "p0": base_origin + np.array([0.0, 0.0, -0.12]),
            "p1": base_origin + np.array([0.08, 0.95, -0.20]),
            "p2": np.array([0.04, 0.18, -0.26], dtype=np.float32),
            "p3": np.array([0.10, 0.88, -0.28], dtype=np.float32),
            "r_base": 0.036, "r_tip": 0.018,
            "wire_t0": 1.4, "wire_t1": 3.0, "surf_t0": 1.70, "surf_t1": 3.6,
            "dof": "bg", "seed": 99
        },
        # --- Bouquet fill (v3): 5 additional stems --------------------------------------
        # Stem 9: Upper-Left Outer Stem (open flower)
        {
            "p0": base_origin + np.array([-0.06, 0.0, 0.02]),
            "p1": base_origin + np.array([-0.40, 1.15, 0.10]),
            "p2": np.array([-0.62, 0.10, 0.14], dtype=np.float32),
            "p3": np.array([-0.68, 0.74, 0.10], dtype=np.float32),
            "r_base": 0.044, "r_tip": 0.023,
            "wire_t0": 0.8, "wire_t1": 2.5, "surf_t0": 1.15, "surf_t1": 3.2,
            "dof": "mid", "seed": 111
        },
        # Stem 10: Right Lower Outer Stem (open flower)
        {
            "p0": base_origin + np.array([0.07, 0.0, 0.0]),
            "p1": base_origin + np.array([0.46, 0.80, 0.10]),
            "p2": np.array([0.64, -0.45, 0.16], dtype=np.float32),
            "p3": np.array([0.72, 0.02, 0.12], dtype=np.float32),
            "r_base": 0.044, "r_tip": 0.023,
            "wire_t0": 0.9, "wire_t1": 2.6, "surf_t0": 1.25, "surf_t1": 3.3,
            "dof": "mid", "seed": 122
        },
        # Stem 11: Top Centre Crown Stem (late bloomer)
        {
            "p0": base_origin + np.array([0.0, 0.0, -0.03]),
            "p1": base_origin + np.array([0.02, 1.55, 0.0]),
            "p2": np.array([-0.10, 0.60, 0.02], dtype=np.float32),
            "p3": np.array([-0.06, 1.62, -0.04], dtype=np.float32),
            "r_base": 0.040, "r_tip": 0.021,
            "wire_t0": 1.2, "wire_t1": 2.9, "surf_t0": 1.55, "surf_t1": 3.5,
            "dof": "mid", "seed": 133
        },
        # Stem 12: Front Low Centre-Right Stem (partially open cup)
        {
            "p0": base_origin + np.array([0.09, 0.0, 0.08]),
            "p1": base_origin + np.array([0.36, 0.55, 0.30]),
            "p2": np.array([0.30, -1.00, 0.38], dtype=np.float32),
            "p3": np.array([0.34, -0.52, 0.42], dtype=np.float32),
            "r_base": 0.042, "r_tip": 0.022,
            "wire_t0": 1.5, "wire_t1": 3.0, "surf_t0": 1.85, "surf_t1": 3.6,
            "dof": "mid", "seed": 144
        },
        # Stem 13: Upper-Right Accent Bud Stem
        {
            "p0": base_origin + np.array([0.06, 0.0, -0.08]),
            "p1": base_origin + np.array([0.56, 1.10, -0.05]),
            "p2": np.array([0.60, 0.30, -0.06], dtype=np.float32),
            "p3": np.array([0.66, 1.12, -0.08], dtype=np.float32),
            "r_base": 0.034, "r_tip": 0.018,
            "wire_t0": 1.6, "wire_t1": 3.1, "surf_t0": 1.95, "surf_t1": 3.7,
            "dof": "mid", "seed": 155
        },
    ]

    # 11 Blooming Flowers (Section 3: 6 face-on z>=0.9, 3 three-quarter z=0.76-0.88, 2 profile goblets z=0.3-0.5)
    # 2 flowers dof='bg', 1 dof='fg', rest 'mid'
    flowers_spec = [
        # 1. Main Hero Center Flower (Stem 1: face-on straight to viewer z=0.97, scale 1.28)
        {
            "stem_idx": 1, "node_idx": -1, "offset": np.array([0.0, 0.06, 0.05]),
            "dir": np.array([0.08, 0.22, 0.97]), "scale": 1.28, "open": 1.00,
            "rot": 0.16, "ped_t0": 3.2, "petal_t0": 6.2, "stamen_t0": 10.0,
            "seed": 301, "dof": "mid", "nod_phase": 0.0
        },
        # 2. Hero Center-Right Blossom (Stem 0: face-on z=0.93, scale 1.18)
        {
            "stem_idx": 0, "node_idx": -1, "offset": np.array([0.04, 0.05, 0.04]),
            "dir": np.array([0.18, 0.30, 0.93]), "scale": 1.18, "open": 0.98,
            "rot": -0.24, "ped_t0": 3.4, "petal_t0": 6.5, "stamen_t0": 10.2,
            "seed": 310, "dof": "mid", "nod_phase": 0.6
        },
        # 3. Hero Lower-Left Branch Blossom (Stem 3: face-on z=0.92, scale 1.14)
        {
            "stem_idx": 3, "node_idx": -1, "offset": np.array([-0.02, 0.05, 0.04]),
            "dir": np.array([-0.28, 0.28, 0.92]), "scale": 1.14, "open": 0.96,
            "rot": 0.45, "ped_t0": 3.5, "petal_t0": 6.8, "stamen_t0": 10.4,
            "seed": 320, "dof": "mid", "nod_phase": 1.2
        },
        # 4. Hero Mid-Right Blossom (Stem 2: face-on z=0.91, scale 1.15)
        {
            "stem_idx": 2, "node_idx": -1, "offset": np.array([0.03, 0.06, 0.03]),
            "dir": np.array([0.32, 0.26, 0.91]), "scale": 1.15, "open": 0.98,
            "rot": -0.32, "ped_t0": 3.6, "petal_t0": 7.0, "stamen_t0": 10.5,
            "seed": 330, "dof": "mid", "nod_phase": 1.8
        },
        # 5. Lower-Center Spur Fork (Stem 1 mid: face-on z=0.98, scale 1.08)
        {
            "stem_idx": 1, "node_idx": 42, "offset": np.array([0.12, 0.14, 0.22]),
            "dir": np.array([0.15, -0.12, 0.98]), "scale": 1.08, "open": 0.95,
            "rot": 0.52, "ped_t0": 3.5, "petal_t0": 6.7, "stamen_t0": 10.3,
            "seed": 340, "dof": "mid", "nod_phase": 2.4
        },
        # 6. Upper-Left Crown Blossom (Stem 5: face-on z=0.91, scale 1.08)
        {
            "stem_idx": 5, "node_idx": -1, "offset": np.array([-0.02, 0.04, 0.03]),
            "dir": np.array([-0.26, 0.32, 0.91]), "scale": 1.08, "open": 0.94,
            "rot": 0.85, "ped_t0": 3.8, "petal_t0": 7.3, "stamen_t0": 10.8,
            "seed": 350, "dof": "mid", "nod_phase": 3.0
        },
        # 7. Lower-Left Outer Companion (Stem 3 mid: 3/4 view z=0.78, scale 1.04)
        {
            "stem_idx": 3, "node_idx": 44, "offset": np.array([-0.16, 0.08, 0.14]),
            "dir": np.array([-0.54, 0.32, 0.78]), "scale": 1.04, "open": 0.92,
            "rot": 1.10, "ped_t0": 3.7, "petal_t0": 7.1, "stamen_t0": 10.6,
            "seed": 360, "dof": "mid", "nod_phase": 3.6
        },
        # 8. Mid-Right Outer Companion (Stem 2 mid: 3/4 view z=0.82, scale 1.02)
        {
            "stem_idx": 2, "node_idx": 42, "offset": np.array([0.18, 0.08, 0.12]),
            "dir": np.array([0.54, 0.18, 0.82]), "scale": 1.02, "open": 0.90,
            "rot": 0.60, "ped_t0": 3.9, "petal_t0": 7.5, "stamen_t0": 10.9,
            "seed": 370, "dof": "mid", "nod_phase": 4.2
        },
        # 9. Top Crown Blossom (Stem 4: 3/4 view z=0.86, scale 1.06)
        {
            "stem_idx": 4, "node_idx": -1, "offset": np.array([0.04, 0.04, 0.02]),
            "dir": np.array([0.36, 0.35, 0.86]), "scale": 1.06, "open": 0.92,
            "rot": 0.15, "ped_t0": 4.0, "petal_t0": 7.7, "stamen_t0": 11.1,
            "seed": 380, "dof": "mid", "nod_phase": 4.8
        },
        # 10. Profile Goblet 1: Foreground Left Edge (Stem 6: z=0.42, scale 1.16, dof='fg')
        {
            "stem_idx": 6, "node_idx": -1, "offset": np.array([-0.05, 0.06, 0.06]),
            "dir": np.array([-0.82, 0.38, 0.42]), "scale": 1.16, "open": 0.88,
            "rot": 0.40, "ped_t0": 3.6, "petal_t0": 6.9, "stamen_t0": 10.5,
            "seed": 390, "dof": "fg", "nod_phase": 5.2
        },
        # 11. Profile Goblet 2: Background Right Depth (Stem 0 mid: z=0.48, scale 0.95, dof='bg')
        {
            "stem_idx": 0, "node_idx": 38, "offset": np.array([0.14, 0.10, -0.12]),
            "dir": np.array([0.76, 0.42, 0.48]), "scale": 0.95, "open": 0.88,
            "rot": -0.65, "ped_t0": 4.2, "petal_t0": 8.0, "stamen_t0": 11.3,
            "seed": 400, "dof": "bg", "nod_phase": 5.8
        },
        # 12. Upper-Left Outer Blossom (Stem 9: 3/4 view)
        {
            "stem_idx": 9, "node_idx": -1, "offset": np.array([-0.02, 0.05, 0.03]),
            "dir": np.array([-0.46, 0.30, 0.83]), "scale": 1.02, "open": 0.94,
            "rot": 0.30, "ped_t0": 3.7, "petal_t0": 7.2, "stamen_t0": 10.7,
            "seed": 410, "dof": "mid", "nod_phase": 0.9
        },
        # 13. Right Lower Outer Blossom (Stem 10: 3/4 view)
        {
            "stem_idx": 10, "node_idx": -1, "offset": np.array([0.02, 0.05, 0.03]),
            "dir": np.array([0.50, 0.12, 0.86]), "scale": 1.00, "open": 0.92,
            "rot": -0.50, "ped_t0": 3.9, "petal_t0": 7.6, "stamen_t0": 11.0,
            "seed": 420, "dof": "mid", "nod_phase": 2.1
        },
        # 14. Top Centre Crown Blossom (Stem 11: later bloomer, smaller)
        {
            "stem_idx": 11, "node_idx": -1, "offset": np.array([0.0, 0.05, 0.02]),
            "dir": np.array([0.04, 0.34, 0.94]), "scale": 0.92, "open": 0.86,
            "rot": 0.70, "ped_t0": 4.1, "petal_t0": 8.4, "stamen_t0": 11.6,
            "seed": 430, "dof": "mid", "nod_phase": 3.3
        },
        # 15. Front Low Centre-Right Cup (Stem 12: partially open, goblet-forward)
        {
            "stem_idx": 12, "node_idx": -1, "offset": np.array([0.0, 0.05, 0.04]),
            "dir": np.array([0.18, -0.02, 0.98]), "scale": 0.94, "open": 0.74,
            "rot": 0.20, "ped_t0": 4.2, "petal_t0": 8.2, "stamen_t0": 11.4,
            "seed": 440, "dof": "mid", "nod_phase": 4.4
        },
    ]
    # Stage 2 Closed Accent Buds (Stems 7 & 8)
    bud_heads = [
        {"stem_idx": 7, "t0": 3.4, "dof": "mid", "scale": 1.02},
        {"stem_idx": 8, "t0": 3.8, "dof": "bg",  "scale": 0.94},
        {"stem_idx": 13, "t0": 4.0, "dof": "mid", "scale": 0.98},
    ]
    # ---- Attachment planning (v2.4): every head gets an explicit receptacle point R and axis A.
    # Terminal heads: the stem is retargeted so stem tip + peduncle neck land exactly on the original head
    # centre R, and the neck ends coaxial with the flower axis A (no more arbitrary world-space offsets).
    def _stem_curve(s, n=64):
        uu = np.linspace(0.0, 1.0, n, dtype=np.float32)
        pp, tt = eval_cubic_bezier(s["p0"], s["p1"], s["p2"], s["p3"], uu)
        return pp, normalize_v3(tt)

    orig_curves = [_stem_curve(s) for s in stems_spec]
    bud_lean = {7: (0.16, 0.0, 0.22), 8: (-0.10, 0.0, 0.30), 13: (0.20, 0.0, 0.20)}
    heads = []
    for f in flowers_spec:
        h = dict(f)
        h["kind"] = "flower"
        pos0, tan0 = orig_curves[h["stem_idx"]]
        if h["node_idx"] == -1:
            h["R"] = (stems_spec[h["stem_idx"]]["p3"] + np.asarray(h["offset"])).astype(np.float32)
        else:
            h["R"] = (pos0[h["node_idx"]] + np.asarray(h["offset"])).astype(np.float32)
        h["A"] = normalize_v3(np.asarray(h["dir"], dtype=np.float32))
        h["chord"] = 0.19
        h["head_t0_min"] = h["ped_t0"] + 0.2
        heads.append(h)
    for bd in bud_heads:
        pos0, tan0 = orig_curves[bd["stem_idx"]]
        A = normalize_v3(tan0[-1] + np.array(bud_lean[bd["stem_idx"]], dtype=np.float32))
        h = dict(bd)
        h.update(kind="bud", node_idx=-1, A=A.astype(np.float32), open=0.0, rot=0.3 * bd["stem_idx"],
                 seed=250 + bd["stem_idx"], nod_phase=0.7 * bd["stem_idx"],
                 R=(pos0[-1] + 0.03 * A).astype(np.float32), chord=0.14, head_t0_min=bd["t0"] + 0.3)
        heads.append(h)
    for h in heads:
        if h["node_idx"] != -1:
            continue
        s = stems_spec[h["stem_idx"]]
        p2 = np.asarray(s["p2"], dtype=np.float32)
        t_est = normalize_v3(np.asarray(s["p3"], dtype=np.float32) - p2)
        p3n = h["R"] - h["chord"] * normalize_v3(t_est + h["A"])
        for _ in range(2):
            t_est = normalize_v3(p3n - p2)
            p3n = h["R"] - h["chord"] * normalize_v3(t_est + h["A"])
        s["p3"] = p3n.astype(np.float32)

    # 22 Broad Glaucous Leaves framing lower third and stem junctions (Section 9)
    # Width 0.16 to 0.22, Length 1.0 to 1.3
    leaves_spec = [
        # Lower basal shroud leaves wrapping bundle
        (0, 10, -0.85, 0.35, 1.25, 0.21, 0.5, "mid"),
        (0, 22,  0.88, 0.40, 1.15, 0.19, 0.9, "mid"),
        (1,  8, -1.20, 0.38, 1.28, 0.22, 0.6, "mid"),
        (1, 20,  0.72, 0.42, 1.12, 0.18, 1.0, "mid"),
        (2, 10,  1.15, 0.36, 1.20, 0.20, 0.7, "mid"),
        (2, 22, -0.65, 0.44, 1.10, 0.18, 1.2, "mid"),
        (3,  8, -1.30, 0.40, 1.18, 0.19, 0.8, "mid"),
        (3, 18,  0.60, 0.46, 1.05, 0.17, 1.3, "mid"),
        (4, 12,  0.95, 0.32, 1.15, 0.18, 1.0, "mid"),
        (4, 26, -0.82, 0.36, 1.02, 0.16, 1.5, "mid"),
        (5, 12, -0.95, 0.30, 1.10, 0.18, 1.1, "mid"),
        (5, 24,  0.78, 0.34, 0.98, 0.16, 1.6, "mid"),
        (6, 10, -1.35, 0.42, 1.22, 0.21, 1.1, "fg"),
        (6, 22,  0.55, 0.45, 1.05, 0.18, 1.5, "fg"),
        (7, 14,  0.80, 0.28, 0.95, 0.16, 1.4, "mid"),
        (7, 28, -0.70, 0.32, 0.88, 0.15, 1.8, "mid"),
        (8, 12,  0.50, 0.26, 0.98, 0.16, 1.5, "bg"),
        (8, 24, -0.52, 0.30, 0.90, 0.15, 1.9, "bg"),
        # Upper junction accent leaves
        (0, 36, -0.55, 0.45, 0.92, 0.16, 1.6, "mid"),
        (1, 34,  0.48, 0.48, 0.88, 0.15, 1.7, "mid"),
        (2, 34,  0.75, 0.42, 0.86, 0.15, 1.8, "mid"),
        (3, 30, -0.85, 0.50, 0.82, 0.14, 1.9, "mid"),
        # Leaves supporting the additional stems (v3)
        (9,  10, -1.10, 0.40, 1.12, 0.19, 1.2, "mid"),
        (9,  26,  0.70, 0.44, 0.92, 0.16, 1.7, "mid"),
        (10, 10,  1.05, 0.38, 1.15, 0.19, 1.3, "mid"),
        (10, 26, -0.60, 0.44, 0.92, 0.16, 1.8, "mid"),
        (11, 12,  0.85, 0.34, 0.95, 0.16, 1.6, "bg"),
        (12,  8, -0.80, 0.40, 1.00, 0.18, 1.8, "mid"),
        (12, 22,  0.75, 0.44, 0.88, 0.15, 2.0, "mid"),
    ]

    stem_data = []
    stem_els = []
    for s in stems_spec:
        el, pos_seq, tan_seq = generate_rose_stem(
            p0=s["p0"], p1=s["p1"], p2=s["p2"], p3=s["p3"], r_base=s["r_base"] * 1.05, r_tip=s["r_tip"],
            Nu=64, Nv=23, wire_t0=s["wire_t0"], wire_t1=s["wire_t1"], surf_t0=s["surf_t0"], surf_t1=s["surf_t1"],
            rng_seed=s["seed"], dof_layer=s["dof"])
        elements.append(el)
        stem_els.append(el)
        stem_data.append((pos_seq, tan_seq, s))
        elements.extend(generate_rose_thorns(pos_seq, tan_seq, s["r_base"] * 1.05, s["r_tip"], s["surf_t0"], s["surf_t1"],
                                             rng_seed=s["seed"] + 5, dof_layer=s["dof"], n=5 if s["dof"] != "bg" else 3,
                                             size=1.0))

    # compound pinnate leaves (5 leaflets low on the bundle, 3 higher up), same placement/timeline as the tulip leaves
    for li, (s_idx, p_idx, az, tilt, l_len, l_wid, l_t0, l_dof) in enumerate(leaves_spec):
        pos_seq, tan_seq, _ = stem_data[s_idx]
        elements.extend(generate_rose_leaf(
            origin=pos_seq[p_idx], direction=tan_seq[p_idx], length=l_len * 0.98, width=l_wid * 1.22,
            azimuth=az, tilt=tilt, wire_t0=l_t0, wire_t1=l_t0 + 1.2, surf_t0=l_t0 + 0.3, surf_t1=l_t0 + 1.6,
            rng_seed=100 + s_idx * 10 + p_idx, dof_layer=l_dof, n_leaflets=5 if p_idx <= 10 else 3))

    # ---- Heads: peduncle neck + hip -> 5 sepals -> ~30 petals in a golden-angle spiral ----------------------
    PETAL_DELAY = [0.0, 0.6, 1.4, 2.4, 3.4]       # outer whorl opens first, heart last (settles through ~14 s)
    PETAL_DUR = [2.6, 3.0, 3.4, 3.8, 4.0]
    for h in heads:
        pos_seq, tan_seq, s = stem_data[h["stem_idx"]]
        sc = h["scale"] * ROSE_HEAD_SCALE
        dof = h["dof"]
        R, A = h["R"], h["A"]
        basis = build_basis_from_dir(A)
        terminal = (h["node_idx"] == -1)
        if terminal:
            q0, T0, r0 = pos_seq[-1], tan_seq[-1], s["r_tip"]
            neck_t0 = s["surf_t1"] - 0.10
        else:
            ni = h["node_idx"]
            q0, T0 = pos_seq[ni], tan_seq[ni]
            u_n = ni / float(len(pos_seq) - 1)
            r0 = 0.85 * (s["r_base"] * (1.0 - u_n) + s["r_tip"] * u_n)
            neck_t0 = s["surf_t1"] - 0.50
        neck_dur = 0.95
        q_end = R + A * (0.030 * sc)
        chord = float(np.linalg.norm(q_end - q0))
        q1 = q0 + (T0 * (0.42 * chord) if terminal else normalize_v3(0.6 * T0 + 0.4 * normalize_v3(R - q0)) * (0.35 * chord))
        q2 = q_end - A * (0.42 * chord)
        el_neck, _, _ = generate_rose_stem(
            p0=q0, p1=q1, p2=q2, p3=q_end, r_base=r0, r_tip=0.021 * sc, Nu=40, Nv=19,
            wire_t0=neck_t0 - 0.2, wire_t1=neck_t0 + neck_dur, surf_t0=neck_t0, surf_t1=neck_t0 + neck_dur,
            rng_seed=h["seed"] + 2, dof_layer=dof, cap_radius=0.054 * sc, cap_len=0.15 * sc)
        elements.append(el_neck)
        reg = dict(R=R, A=A, sc=sc, terminal=terminal, neck=el_neck, stem=stem_els[h["stem_idx"]], petals=[], sepals=[], kind=h["kind"])
        HEAD_REGISTRY.append(reg)

        head_t0 = max(h["head_t0_min"], neck_t0 + neck_dur - 0.10)
        tone = ((h["seed"] // 10) % 7 - 3) / 3.0 * 0.8
        base_rot = h["rot"]
        pt0 = h.get("petal_t0", 1.0e9)
        nod_phase = h["nod_phase"]
        is_bud = (h["kind"] == "bud")

        # sepals: five, two with leafy appendages; they hug the bud and curl back as the outer petals peel
        for k in range(5):
            sp_el = (generate_rose_sepal(
                center=R, basis=basis, azimuth=base_rot + 0.6 + k * (2.0 * math.pi / 5.0), scale=sc, max_open=h["open"],
                appendage=(k in (0, 2)), wire_t0=head_t0 - 0.2, wire_t1=head_t0 + 0.7, surf_t0=head_t0 - 0.05 + 0.03 * k,
                surf_t1=head_t0 + 0.9 + 0.03 * k, bloom_t0=pt0 - 0.3 + 0.12 * k, bloom_t1=pt0 + 2.7 + 0.12 * k,
                rng_seed=h["seed"] + 700 + k, dof_layer=dof, head_nod_phase=nod_phase))
            elements.append(sp_el); reg["sepals"].append(sp_el)

        dew_ok = DEW_ENABLED and dof != "bg" and not is_bud
        for idx, (wi, az, yl, rbs) in enumerate(rose_head_phyllotaxis(base_rot)):
            if is_bud and wi == 4:
                pass
            el_p = generate_rose_petal(
                center=R, basis=basis, whorl_idx=wi, azimuth=az, scale=sc, max_openness=h["open"], y_lift=yl,
                wire_t0=head_t0 - 0.15 + 0.03 * idx, wire_t1=head_t0 + 0.75 + 0.03 * idx,
                surf_t0=head_t0 + 0.03 * idx, surf_t1=head_t0 + 1.05 + 0.03 * idx,
                bloom_t0=pt0 + PETAL_DELAY[wi], bloom_t1=pt0 + PETAL_DELAY[wi] + PETAL_DUR[wi],
                rng_seed=h["seed"] + idx, dof_layer=dof, head_nod_phase=nod_phase, tone=tone, rb_shift=rbs,
                zoff=-PETAL_ZRANGE * sc * (idx / float(ROSE_PETALS_PER_HEAD - 1) - 0.5) * 2.0)
            if dew_ok and wi <= 2 and (idx % 2 == 0):
                rr = np.random.RandomState(h["seed"] * 7 + idx)
                Nu_, Nv_ = el_p.P.shape[:2]
                el_p.dew = [(int(rr.uniform(0.40, 0.88) * (Nu_ - 1)), int(rr.uniform(0.2, 0.8) * (Nv_ - 1)),
                             float(rr.uniform(0.9, 1.5))) for _ in range(2)]
                el_p.dew_t0 = 9.6 + 0.35 * (idx % 7)
            elements.append(el_p); reg["petals"].append(el_p)

    # ---- Satin ribbon tied around the real stem bundle ---------------------------------------------------------
    elements.extend(build_ribbon(stem_data))
    return elements


# ============================================================================
# STUDIO BACKDROP, CAMERA PROJECTION & PBR/SSS SHADING
# ============================================================================
STUDIO_STYLE = "ivory"   # "ivory" | "pearl" | "champagne"

# (centre RGB, edge RGB, floor RGB) per premium light-studio treatment
_STUDIO_PALETTES = {
    "ivory":     ((250, 244, 232), (221, 207, 187), (206, 190, 168)),
    "pearl":     ((246, 245, 243), (214, 213, 214), (196, 195, 197)),
    "champagne": ((243, 230, 208), (206, 184, 156), (190, 166, 138)),
}


def create_tulip_studio_backdrop(style=None):
    """
    Premium light studio backdrop: soft warm key glow behind the bouquet, gentle vignette,
    slightly deeper floor falloff for studio depth. Light triangular dither avoids banding.
    """
    style = style or STUDIO_STYLE
    c_ctr, c_edge, c_floor = [np.array(c, dtype=np.float32) for c in _STUDIO_PALETTES[style]]
    y = np.linspace(-1.0, 1.0, HEIGHT, dtype=np.float32)[:, None]
    x = np.linspace(-1.0, 1.0, WIDTH, dtype=np.float32)[None, :]

    r2_center = (x * 0.80) ** 2 + ((y + 0.08) * 0.78) ** 2
    glow = np.exp(-1.25 * r2_center)[..., None]

    # Warm, slightly off-axis key bloom (upper-left behind the subject)
    r2_key = ((x + 0.18) * 0.95) ** 2 + ((y + 0.30) * 0.90) ** 2
    key = np.exp(-2.4 * r2_key)[..., None]

    # Floor falloff: gently deeper toward the bottom of frame
    floor = smoothstep(0.10, 1.25, y)[..., None]

    rgb = c_edge[None, None, :] * (1.0 - glow) + c_ctr[None, None, :] * glow
    rgb = rgb + 5.0 * key
    rgb = rgb * (1.0 - 0.38 * floor) + c_floor[None, None, :] * (0.38 * floor) * (0.65 + 0.35 * glow)

    rng = np.random.RandomState(42)
    dither = (rng.uniform(-0.5, 0.5, size=rgb.shape) + rng.uniform(-0.5, 0.5, size=rgb.shape)).astype(np.float32)
    rgb = np.clip(rgb + dither, 0.0, 255.0)
    return np.rint(rgb[..., ::-1]).astype(np.uint8)   # RGB -> BGR


STUDIO_BG = create_tulip_studio_backdrop()


def project_points(P_world, cam_rot, cam_target, cam_dist, fov_scale):
    P_rel = (P_world - cam_target) @ cam_rot.T
    z_depth = cam_dist - P_rel[..., 2]
    z_safe = np.maximum(z_depth, 0.25)
    sx = (WIDTH * 0.50) + (P_rel[..., 0] / z_safe) * fov_scale
    sy = (HEIGHT * 0.52) - (P_rel[..., 1] / z_safe) * fov_scale
    return sx, sy, z_depth, P_rel


def compute_lighting(normals_cam, base_rgb, sss_strength, spec_strength, shininess, b_prog=1.0, u_quad=None, sss_tint=None, velvet=0.0):
    """
    Physically-based 3D botanical shader (same model as the Sakura reference):
      - Neutral-warm key light from upper-left-front
      - Soft cool sky fill light from the right
      - Rim backlight + Fresnel + Subsurface Scattering (SSS) for translucent tepals
        (SSS tint is warm scarlet; optional velvet grazing sheen)
      - Micro-cuticle Blinn-Phong specular highlight
      - Gentle filmic shoulder that preserves delicate colour gradients
    `b_prog` and `u_quad` are accepted for API compatibility.
    """
    L_key = normalize_v3(np.array([-0.38, 0.58, 0.72], dtype=np.float32))
    L_fill = normalize_v3(np.array([0.68, -0.18, 0.71], dtype=np.float32))
    L_rim = normalize_v3(np.array([0.15, 0.75, -0.64], dtype=np.float32))
    L_bounce = normalize_v3(np.array([0.10, -0.80, 0.55], dtype=np.float32))
    V_dir = np.array([0.0, 0.0, 1.0], dtype=np.float32)

    nz = normals_cam[..., 2:3]
    N = np.where(nz < 0.0, -normals_cam, normals_cam)

    ndotl_key = np.sum(N * L_key, axis=-1, keepdims=True)
    diff_key = np.clip((ndotl_key + 0.22) / 1.22, 0.0, 1.0)

    ndotl_fill = np.sum(N * L_fill, axis=-1, keepdims=True)
    diff_fill = np.clip((ndotl_fill + 0.35) / 1.35, 0.0, 1.0)

    ndotv = np.clip(np.sum(N * V_dir, axis=-1, keepdims=True), 0.0, 1.0)
    fresnel_rim = (1.0 - ndotv) ** 2.2
    back_trans = np.clip(np.sum(N * L_rim, axis=-1, keepdims=True) * 0.5 + 0.5, 0.0, 1.0)
    sss = sss_strength * (0.55 * fresnel_rim + 0.45 * back_trans)

    H_key = normalize_v3(L_key + V_dir)
    ndoth = np.clip(np.sum(N * H_key, axis=-1, keepdims=True), 0.0, 1.0)
    # Satin/waxy cuticle: tight highlight + broad soft sheen lobe
    spec = spec_strength * (ndoth ** shininess) + 0.45 * spec_strength * (ndoth ** 7.0)

    # Warm ivory bounce from the studio floor/walls (soft fill from below)
    ndotl_b = np.sum(N * L_bounce, axis=-1, keepdims=True)
    diff_bounce = np.clip((ndotl_b + 0.25) / 1.25, 0.0, 1.0)
    bounce_col = np.array([1.00, 0.90, 0.78], dtype=np.float32)

    key_col = np.array([1.02, 0.98, 0.95], dtype=np.float32)
    fill_col = np.array([0.78, 0.82, 0.92], dtype=np.float32)
    sss_col = np.array([0.74, 0.86, 1.04], dtype=np.float32) if sss_tint is None else sss_tint

    velvet_t = velvet * (1.0 - ndotv) ** 2.6 * (0.45 + 0.55 * diff_key)
    lit_rgb = (
        base_rgb * (0.24 + 0.66 * diff_key * key_col + 0.20 * diff_fill * fill_col + 0.12 * diff_bounce * bounce_col)
        + base_rgb * sss * sss_col
        + spec * np.array([1.0, 0.97, 0.95], dtype=np.float32)
        + velvet_t * np.array([1.0, 0.28, 0.24], dtype=np.float32)
    )

    lit_rgb = np.clip(lit_rgb, 0.0, 1.25)
    lit_rgb = lit_rgb / (1.0 + 0.20 * lit_rgb) * 1.12
    return np.clip(lit_rgb, 0.0, 1.0)


# ============================================================================
# SINGLE-FRAME 3D RENDERER (WITH DEPTH OF FIELD & BOKEH)
# ============================================================================
PETAL_SSS_TINT = np.array([1.05, 0.20, 0.14], dtype=np.float32)   # translucent rose edges glow warm scarlet
MATERIAL_SSS = {"petal": PETAL_SSS_TINT, "sepal": np.array([0.55, 0.95, 0.30], np.float32),
                "leaf": np.array([0.60, 1.00, 0.30], np.float32), "stem": np.array([0.60, 0.95, 0.35], np.float32)}
VELVET = {"petal": 0.55, "sepal": 0.05, "leaf": 0.0, "stem": 0.0}


def compute_satin_lighting(normals_cam, P_s, cam_rot, base_rgb):
    """Satin ribbon shading: Kajiya-Kay anisotropic highlight along the weave (strip) direction, soft folds,
    deeper red in shadow and lighter red on exposed curves."""
    L_key = normalize_v3(np.array([-0.38, 0.58, 0.72], dtype=np.float32))
    L_fill = normalize_v3(np.array([0.68, -0.18, 0.71], dtype=np.float32))
    V_dir = np.array([0.0, 0.0, 1.0], dtype=np.float32)
    d_u = 0.5 * ((P_s[1:, :-1] - P_s[:-1, :-1]) + (P_s[1:, 1:] - P_s[:-1, 1:]))
    T = normalize_v3(d_u @ cam_rot.T)
    N = np.where(normals_cam[..., 2:3] < 0.0, -normals_cam, normals_cam)
    diff_key = np.clip((np.sum(N * L_key, -1, keepdims=True) + 0.20) / 1.20, 0.0, 1.0)
    diff_fill = np.clip((np.sum(N * L_fill, -1, keepdims=True) + 0.35) / 1.35, 0.0, 1.0)
    ndotv = np.clip(np.sum(N * V_dir, -1, keepdims=True), 0.0, 1.0)
    H = normalize_v3(L_key + V_dir)
    th = np.sum(T * H, -1, keepdims=True)
    sin_th = np.sqrt(np.clip(1.0 - th * th, 0.0, 1.0))
    sharp = (sin_th ** 140) * 1.00 * (0.35 + 0.65 * diff_key)
    broad = (sin_th ** 16) * 0.20 * diff_key
    sheen = (1.0 - ndotv) ** 3.0 * 0.30
    lite = np.array([1.0, 0.62, 0.60], np.float32)
    col = base_rgb * (0.16 + 0.74 * diff_key * np.array([1.02, 0.98, 0.95], np.float32) + 0.22 * diff_fill) \
        + (sharp + broad) * lite + sheen * base_rgb * np.array([1.2, 0.5, 0.5], np.float32)
    col = np.clip(col, 0.0, 1.35)
    col = col / (1.0 + 0.20 * col) * 1.12
    return np.clip(col, 0.0, 1.0)
SCENE_ELEMENTS = None


PFLOWERS = []
POLLEN_PER_FLOWER = 16


def build_pollen_registry(elements):
    """Group golden anthers by flower so each open tulip can emit its own pollen shimmer."""
    groups = {}
    for el in elements:
        if el.pollen_tip is not None and el.anchor is not None:
            groups.setdefault(tuple(np.round(el.anchor, 5)), []).append(el)
    reg = []
    for key, els in groups.items():
        anchor = np.array(key, dtype=np.float32)
        opens = np.array([e.pollen_tip[1] for e in els], dtype=np.float32)
        mean_open = opens.mean(axis=0)
        axis = mean_open - anchor
        unit = float(np.linalg.norm(axis))
        if unit < 1e-6:
            continue
        axis = axis / unit
        helper = np.array([0.0, 1.0, 0.0], dtype=np.float32) if abs(axis[1]) < 0.9 else np.array([1.0, 0.0, 0.0], dtype=np.float32)
        p1 = normalize_v3(np.cross(axis, helper))
        p2 = normalize_v3(np.cross(axis, p1))
        reg.append({
            "anchor": anchor, "els": els, "axis": axis, "p1": p1, "p2": p2, "unit": unit,
            "t_on": min(e.surf_t0 for e in els) + 1.1, "dof": els[0].dof_layer,
        })
    return reg


def init_worker(w=None, h=None, show_hud=False, style=None):
    global SCENE_ELEMENTS, WIDTH, HEIGHT, STUDIO_BG, SHOW_HUD, STUDIO_STYLE, PFLOWERS
    if style is not None:
        STUDIO_STYLE = style
    if w is not None and h is not None:
        WIDTH, HEIGHT = w, h
    STUDIO_BG = create_tulip_studio_backdrop()
    SHOW_HUD = show_hud
    SCENE_ELEMENTS = build_rose_scene()
    PFLOWERS = build_pollen_registry(SCENE_ELEMENTS)


def rasterize_layer(canvas, quad_pts_list, quad_z_list, quad_bgr_list, pollen_list):
    if not quad_pts_list and not pollen_list:
        return

    pollen_list.sort(key=lambda x: x[0], reverse=True)
    n_pol = len(pollen_list)
    pol_ptr = 0

    if quad_pts_list:
        all_pts = np.concatenate(quad_pts_list, axis=0)
        all_z = np.concatenate(quad_z_list, axis=0)
        all_bgr = np.concatenate(quad_bgr_list, axis=0).tolist()
        order = np.argsort(all_z)[::-1]

        for idx in order:
            qz = float(all_z[idx])
            while pol_ptr < n_pol and pollen_list[pol_ptr][0] >= qz:
                _, px_i, py_i, r_int, core_bgr, rim_bgr = pollen_list[pol_ptr]
                cv2.circle(canvas, (px_i, py_i), r_int + 1, rim_bgr, -1, lineType=cv2.LINE_AA)
                cv2.circle(canvas, (px_i, py_i), r_int, core_bgr, -1, lineType=cv2.LINE_AA)
                pol_ptr += 1

            cv2.fillConvexPoly(
                canvas, all_pts[idx], all_bgr[idx], lineType=cv2.LINE_AA, shift=SHIFT
            )

    while pol_ptr < n_pol:
        _, px_i, py_i, r_int, core_bgr, rim_bgr = pollen_list[pol_ptr]
        cv2.circle(canvas, (px_i, py_i), r_int + 1, rim_bgr, -1, lineType=cv2.LINE_AA)
        cv2.circle(canvas, (px_i, py_i), r_int, core_bgr, -1, lineType=cv2.LINE_AA)
        pol_ptr += 1


def _snap_cycles(omega, T_L):
    return max(1, int(round(abs(omega) * T_L / (2.0 * math.pi))))


def make_tail_clock(k, bridge_sec=3.0, loop_sec=16.0, petal_strategy="s1"):
    dt_tail = (k + 1) / FPS
    t = DURATION + dt_tail
    phase = 2.0 * math.pi * dt_tail / loop_sec
    w = float(smootherstep(0.0, bridge_sec, dt_tail)) if bridge_sec > 0.0 else 1.0
    return {
        "T_I": DURATION,
        "T_B": float(bridge_sec),
        "T_L": float(loop_sec),
        "dt_tail": dt_tail,
        "phase": phase,
        "w": w,
        "petal_strategy": petal_strategy,
    }


def render_frame(frame_idx, total_frames=TOTAL_FRAMES):
    t = (frame_idx / max(1, total_frames - 1)) * DURATION
    p_all = frame_idx / max(1, total_frames - 1)
    return render_state(t, p_all, clock=None)


def render_tail_frame(k, bridge_sec=3.0, loop_sec=16.0, petal_strategy="s1"):
    clock = make_tail_clock(k, bridge_sec=bridge_sec, loop_sec=loop_sec, petal_strategy=petal_strategy)
    return render_state(clock["T_I"] + clock["dt_tail"], 1.0, clock=clock)


def render_state(t, p_all, clock=None):
    global SCENE_ELEMENTS
    global PFLOWERS
    if SCENE_ELEMENTS is None:
        SCENE_ELEMENTS = build_rose_scene()
        PFLOWERS = build_pollen_registry(SCENE_ELEMENTS)

    bg_fade = 0.35 + 0.65 * smootherstep(0.0, 1.5, t)
    canvas = (STUDIO_BG.astype(np.float32) * (0.90 + 0.10 * smootherstep(0.0, 1.5, t))).astype(np.uint8)
    bg_only = canvas.copy()

    # 1. Camera Trajectory (identical to reference)
    azimuth = (
        -0.24
        + 0.44 * smootherstep(0.0, 0.72, p_all)
        + 0.16 * math.sin(max(0.0, (p_all - 0.65) / 0.35) * math.pi)
    )
    elevation = (
        0.04
        + 0.10 * smootherstep(0.12, 0.65, p_all)
        - 0.04 * smootherstep(0.72, 1.0, p_all)
    )

    y_target = -0.42 * (1.0 - smootherstep(0.0, 0.35, p_all)) - 0.04 * smootherstep(0.18, 0.65, p_all)
    x_target = -0.10 * (1.0 - smootherstep(0.0, 0.28, p_all)) + 0.02 * smootherstep(0.28, 0.80, p_all)
    cam_target = np.array([x_target, y_target, 0.06], dtype=np.float32)
    cam_dist = 4.80 - 0.10 * smootherstep(0.20, 0.88, p_all)
    if clock is not None:
        w_c = clock["w"]
        ph = clock["phase"]
        azimuth += w_c * 0.08 * math.sin(ph)
        elevation += w_c * 0.015 * math.sin(ph + math.pi * 0.5)
        cam_dist += w_c * 0.04 * math.sin(2.0 * ph)
    cam_rot = rot_x(elevation) @ rot_y(azimuth)
    fov_scale = 1580.0 * (HEIGHT / 1920.0)

    wind_amp = 0.022 * smootherstep(6.5, 14.0, t)
    old_wind = np.array([
        wind_amp * math.sin(t * 1.45),
        wind_amp * 0.45 * math.cos(t * 1.15),
        wind_amp * 0.60 * math.sin(t * 1.25 + 0.8)
    ], dtype=np.float32)
    if clock is not None:
        w_c = clock["w"]
        T_L = clock["T_L"]
        ph = clock["phase"]
        new_wind = np.array([
            wind_amp * math.sin(_snap_cycles(1.45, T_L) * ph),
            wind_amp * 0.45 * math.cos(_snap_cycles(1.15, T_L) * ph),
            wind_amp * 0.60 * math.sin(_snap_cycles(1.25, T_L) * ph + 0.8)
        ], dtype=np.float32)
        wind_vec = (1.0 - w_c) * old_wind + w_c * new_wind
    else:
        wind_vec = old_wind

    # 2. Evaluate & Bucket Active Elements
    layers = {
        "bg": {"pts": [], "z": [], "bgr": [], "pollen": []},
        "mid": {"pts": [], "z": [], "bgr": [], "pollen": []},
        "fg": {"pts": [], "z": [], "bgr": [], "pollen": []},
    }
    wire_lines = []
    wave_particles = []

    global_wire_alpha = 1.0 - smootherstep(13.0, 14.5, t)
    if clock is not None:
        assert global_wire_alpha == 0.0, f"Wireframe active in tail: {global_wire_alpha}"

    for el in SCENE_ELEMENTS:
        if t < el.wire_t0:
            continue

        w_prog = smootherstep(el.wire_t0, el.wire_t1, t)
        s_prog = smootherstep(el.surf_t0, el.surf_t1, t)

        P_full, C_full, b_prog = el.evaluate_mesh(t, wind_vec=wind_vec, clock=clock)
        P_wire, C_wire = P_full, C_full                   # wireframe pass keeps the coarse construction mesh
        rf = REFINE.get(el.material, 1) if REFINE_ON else 1
        if rf > 1 and s_prog > 0.002:
            P_full = refine2(P_full)
            C_full = refine2(C_full, clip01=True)

        if s_prog > 0.002:
            P_s, normals_s, c_quad_s, u_quad = slice_mesh_along_u(P_full, C_full, s_prog)
            normals_cam = normals_s @ cam_rot.T
            sx, sy, zd, _ = project_points(P_s, cam_rot, cam_target, cam_dist, fov_scale)

            if c_quad_s.shape[-1] == 6:
                # two-sided petal pigment: outer-surface look vs inner-surface look, chosen by facing
                c_quad_s = np.where(normals_cam[..., 2:3] >= 0.0, c_quad_s[..., :3], c_quad_s[..., 3:])

            if el.material == "satin":
                lit_rgb = compute_satin_lighting(normals_cam, P_s, cam_rot, c_quad_s)
            else:
                lit_rgb = compute_lighting(
                    normals_cam, c_quad_s, el.sss_strength, el.spec_strength, el.shininess,
                    b_prog=b_prog, u_quad=u_quad,
                    sss_tint=MATERIAL_SSS.get(el.material), velvet=VELVET.get(el.material, 0.0)
                )

            # Growth Wavefront: rim_glow & wave_particles on leading edge (Section 7.2)
            if s_prog < 0.992:
                dist_edge = s_prog - u_quad
                rim_glow = np.exp(-((dist_edge / 0.075) ** 2)) * (dist_edge >= -0.02)
                glow_col = np.array([0.90, 0.90, 0.92], dtype=np.float32)
                lit_rgb = np.clip(lit_rgb + 0.45 * rim_glow[..., None] * glow_col, 0.0, 1.0)

                if s_prog > 0.04:
                    tip_row = P_s.shape[0] - 1
                    for j_idx in range(0, P_s.shape[1], 4):
                        wave_particles.append((
                            float(sx[tip_row, j_idx]),
                            float(sy[tip_row, j_idx]),
                            (185, 215, 255),  # BGR warm-cream growth sparkle (Sakura reference)
                            2.2
                        ))

            # Seam-Free Quads: 0.55px Outward Quad Expansion (Section 7.1)
            q_x = np.stack([sx[:-1, :-1], sx[1:, :-1], sx[1:, 1:], sx[:-1, 1:]], axis=-1)
            q_y = np.stack([sy[:-1, :-1], sy[1:, :-1], sy[1:, 1:], sy[:-1, 1:]], axis=-1)
            cx_q = np.mean(q_x, axis=-1, keepdims=True)
            cy_q = np.mean(q_y, axis=-1, keepdims=True)
            dx_q = q_x - cx_q
            dy_q = q_y - cy_q
            d_len = np.maximum(np.hypot(dx_q, dy_q), 1e-4)
            q_x_exp = q_x + (dx_q / d_len) * 0.55
            q_y_exp = q_y + (dy_q / d_len) * 0.55

            pts_sub = np.stack([q_x_exp, q_y_exp], axis=-1).reshape(-1, 4, 2)
            pts_int = np.rint(pts_sub * SUBPIX).astype(np.int32)
            z_q = (0.25 * (zd[:-1, :-1] + zd[1:, :-1] + zd[1:, 1:] + zd[:-1, 1:])).reshape(-1)
            if el.material == "satin":
                z_q = z_q - 0.12 - el.zextra      # satin sits proud of the foliage it is tied over (+ knot>loops>tails>band)
            if el.zoff is not None and el.head_axis is not None:
                facing = float(np.clip((cam_rot @ el.head_axis)[2], 0.0, 1.0))
                wgt = float(smoothstep(0.12, 0.55, facing))
                if wgt > 0.0:
                    zc = cam_dist - float(((el.head_center - cam_target) @ cam_rot.T)[2])
                    z_rank = zc + el.zoff + 0.04 * (z_q - zc)
                    z_q = z_q * (1.0 - wgt) + z_rank * wgt
            bgr_q = np.rint(lit_rgb[..., ::-1] * 255.0).astype(np.uint8).reshape(-1, 3)

            bucket = layers[el.dof_layer]
            bucket["pts"].append(pts_int)
            bucket["z"].append(z_q)
            bucket["bgr"].append(bgr_q)

            # Dew beads: tiny refractive-looking highlights on near petals (fade in during the 10-14 s settling window)
            if el.dew is not None and s_prog > 0.98 and t > el.dew_t0:
                dk = float(smootherstep(el.dew_t0, el.dew_t0 + 1.2, t))
                for (di, dj, dr) in el.dew:
                    i_, j_ = min(di * rf, sx.shape[0] - 1), min(dj * rf, sx.shape[1] - 1)
                    qi, qj = min(i_, normals_cam.shape[0] - 1), min(j_, normals_cam.shape[1] - 1)
                    if abs(float(normals_cam[qi, qj, 2])) < 0.35:
                        continue
                    r_int = int(round(dr * dk * HEIGHT / 1920.0 * 1.25))
                    if r_int < 1:
                        continue
                    bucket["pollen"].append((float(zd[i_, j_]) - 0.02, int(round(float(sx[i_, j_]))), int(round(float(sy[i_, j_]))),
                                             r_int, (236, 232, 255), (38, 10, 96)))

            # Anther Pollen Beads (8-12 beads along cleft split, radius 1.6-2.4 px)
            if el.pollen_tip is not None and s_prog > 0.65:
                pos_c, pos_o, rad_px, core_bgr, rim_bgr = el.pollen_tip
                tip_3d = pos_c * (1.0 - b_prog) + pos_o * b_prog
                if wind_vec is not None and el.anchor is not None:
                    dist_a = float(np.linalg.norm(tip_3d - el.anchor))
                    tip_3d = tip_3d + (dist_a ** 1.35) * 0.22 * wind_vec
                tsx, tsy, tzd, _ = project_points(tip_3d[None, :], cam_rot, cam_target, cam_dist, fov_scale)
                anther_scale = smootherstep(0.85, 1.0, s_prog)
                r_int = max(2, int(round(rad_px * anther_scale)))
                bucket["pollen"].append((
                    float(tzd[0]) - 0.012,
                    int(round(float(tsx[0]))),
                    int(round(float(tsy[0]))),
                    r_int, core_bgr, rim_bgr
                ))

        # Wireframe Splines
        base_wire_vis = 1.0 - 0.88 * smootherstep(0.55, 1.0, s_prog)
        if el.extra_wire_t0 is not None and el.extra_wire_t1 is not None:
            unfold_pulse = math.sin(smootherstep(el.extra_wire_t0, el.extra_wire_t1, t) * math.pi)
            base_wire_vis = max(base_wire_vis, 0.58 * unfold_pulse)

        wire_vis = global_wire_alpha * base_wire_vis
        if w_prog > 0.01 and wire_vis > 0.04:
            P_w, _, _, _ = slice_mesh_along_u(P_wire, C_wire, w_prog)
            wsx, wsy, wzd, _ = project_points(P_w, cam_rot, cam_target, cam_dist, fov_scale)
            Nu_w, Nv_w = P_w.shape[:2]
            # Continuous tail fade: avoids a one-frame wireframe pop when wire_vis crosses the cutoff
            wire_fade = float(smoothstep(0.04, 0.10, wire_vis))
            wc_bgr = tuple(int(round(c * 255.0 * (0.30 + 0.70 * wire_vis) * wire_fade)) for c in el.wire_color[::-1])

            v_indices = list(range(0, Nv_w, el.wire_stride_v))
            if (Nv_w - 1) not in v_indices:
                v_indices.append(Nv_w - 1)
            for j in v_indices:
                pts_2d = np.stack([wsx[:, j], wsy[:, j]], axis=-1)
                pts_sub = np.rint(pts_2d * SUBPIX).astype(np.int32)
                z_m = float(np.mean(wzd[:, j])) - 0.015
                wire_lines.append((pts_sub, z_m, wc_bgr, 1))
                if w_prog < 0.97 and (j % (el.wire_stride_v * 2) == 0):
                    wave_particles.append((
                        float(wsx[-1, j]), float(wsy[-1, j]), (200, 230, 255), 2.5
                    ))

            for i in range(0, Nu_w, el.wire_stride_u):
                pts_2d = np.stack([wsx[i, :], wsy[i, :]], axis=-1)
                pts_sub = np.rint(pts_2d * SUBPIX).astype(np.int32)
                z_m = float(np.mean(wzd[i, :])) - 0.015
                wire_lines.append((pts_sub, z_m, wc_bgr, 1))

    # 2b. Golden pollen shimmer: tiny champagne-gold motes rising from each open flower's anthers
    pollen_glow = []
    for pf in PFLOWERS:
        t_on = pf["t_on"]
        intro = float(smootherstep(t_on, t_on + 2.6, t))
        if intro <= 0.01:
            continue
        unit, axis, pp1, pp2 = pf["unit"], pf["axis"], pf["p1"], pf["p2"]
        bucket = layers[pf["dof"]]
        els = pf["els"]
        anchor = pf["anchor"]

        # Warm illuminated centre
        ctr3 = anchor + axis * (unit * 0.85)
        csx, csy, czd, _ = project_points(ctr3[None, :], cam_rot, cam_target, cam_dist, fov_scale)
        if clock is not None:
            w_c = clock["w"]
            ph_c = clock["phase"]
            n_b = _snap_cycles(1.7, clock["T_L"])
            br_old = math.sin(t * 1.7 + float(anchor[0]) * 9.0)
            br_new = math.sin(n_b * ph_c + float(anchor[0]) * 9.0)
            breathe = 0.80 + 0.20 * ((1.0 - w_c) * br_old + w_c * br_new)
        else:
            breathe = 0.80 + 0.20 * math.sin(t * 1.7 + float(anchor[0]) * 9.0)
        pollen_glow.append((float(csx[0]), float(csy[0]), 0.95 * unit * fov_scale / max(float(czd[0]), 0.5), 0.14 * intro * breathe))

        def _emit_motes(fade_w, use_periodic):
            for j in range(POLLEN_PER_FLOWER):
                if fade_w <= 1e-4:
                    break
                el = els[j % len(els)]
                ph = (j * 0.6180339 + 0.13 * (j % 3)) % 1.0
                period = 3.4 + 1.8 * (((j * 7) % 5) / 4.0)
                if use_periodic:
                    T_L = clock["T_L"]
                    n_p = max(1, int(round(T_L / period)))
                    period_s = T_L / n_p
                    life = (clock["dt_tail"] / period_s + ph) % 1.0
                    n_tw = _snap_cycles(5.2, T_L)
                    twinkle = 0.55 + 0.45 * math.sin(n_tw * clock["phase"] + ph * 23.0)
                else:
                    life = ((t - t_on) / period + ph) % 1.0
                    twinkle = 0.55 + 0.45 * math.sin(t * 5.2 + ph * 23.0)
                pos_c, pos_o = el.pollen_tip[0], el.pollen_tip[1]
                b_prog = float(smootherstep(el.bloom_t0, el.bloom_t1, t))
                a_pos = pos_c * (1.0 - b_prog) + pos_o * b_prog
                dist_a = float(np.linalg.norm(a_pos - anchor))
                a_pos = a_pos + (dist_a ** 1.35) * 0.22 * wind_vec
                ang = 2.0 * math.pi * (life * 1.3 + ph * 3.0)
                pos = (a_pos
                       + axis * (1.15 * unit * life)
                       + pp1 * (0.35 * unit * math.sin(ang) * (0.35 + life))
                       + pp2 * (0.35 * unit * math.cos(ang * 0.8) * (0.35 + life)))
                alpha = (math.sin(math.pi * life) ** 1.3) * twinkle * intro * fade_w
                if alpha < 0.14:
                    continue
                psx, psy, pzd, _ = project_points(pos[None, :], cam_rot, cam_target, cam_dist, fov_scale)
                ix, iy = int(round(float(psx[0]))), int(round(float(psy[0])))
                r_px = 1 if (alpha < 0.65 or j % 5) else 2
                core = (int(70 + 120 * alpha), int(195 + 43 * alpha), int(238 + 14 * alpha))   # BGR champagne-gold
                rim = (int(60 + 40 * alpha), int(150 + 55 * alpha), int(205 + 35 * alpha))
                bucket["pollen"].append((float(pzd[0]) - 0.02, ix, iy, r_px, core, rim))
                pollen_glow.append((float(psx[0]), float(psy[0]), 3.5 + 2.5 * alpha, 0.55 * alpha))

        if clock is not None:
            _emit_motes(1.0 - clock["w"], False)
            _emit_motes(clock["w"], True)
        else:
            _emit_motes(1.0, False)

    # 3. Drifting red rose petals (final reveal)
    def _emit_drift_petal(d, sc, pos_c, rx, ry, rz):
        if sc < 0.05:
            return
        R_pet = rot_z(rz) @ rot_y(ry) @ rot_x(rx)
        P_d = pos_c + (DRIFT_P_BASE * sc) @ R_pet.T
        _, normals_d, c_quad_d, _ = slice_mesh_along_u(P_d, DRIFT_C_BASE, 1.0)
        normals_cam_d = normals_d @ cam_rot.T
        c_quad_d = np.where(normals_cam_d[..., 2:3] >= 0.0, c_quad_d[..., :3], c_quad_d[..., 3:])
        sx_d, sy_d, zd_d, _ = project_points(P_d, cam_rot, cam_target, cam_dist, fov_scale)

        lit_d = compute_lighting(normals_cam_d, c_quad_d, 0.30, 0.10, 18.0, b_prog=1.0, sss_tint=PETAL_SSS_TINT, velvet=0.55)
        q_x = np.stack([sx_d[:-1, :-1], sx_d[1:, :-1], sx_d[1:, 1:], sx_d[:-1, 1:]], axis=-1)
        q_y = np.stack([sy_d[:-1, :-1], sy_d[1:, :-1], sy_d[1:, 1:], sy_d[:-1, 1:]], axis=-1)
        pts_int = np.rint(np.stack([q_x, q_y], axis=-1).reshape(-1, 4, 2) * SUBPIX).astype(np.int32)
        z_q = (0.25 * (zd_d[:-1, :-1] + zd_d[1:, :-1] + zd_d[1:, 1:] + zd_d[:-1, 1:])).reshape(-1)
        bgr_q = np.rint(lit_d[..., ::-1] * 255.0).astype(np.uint8).reshape(-1, 3)

        bucket = layers[d["dof"]]
        bucket["pts"].append(pts_int)
        bucket["z"].append(z_q)
        bucket["bgr"].append(bgr_q)

    for d_idx, d in enumerate(DRIFT_SPECS):
        dt = t - d["t_spawn"]
        if dt <= 0.0:
            continue
        fade_in = smootherstep(0.0, 0.8, dt)

        def _old_petal(w_scale):
            sc = d["scale"] * fade_in * w_scale
            pos_c = (
                d["start_pos"]
                + d["vel"] * dt
                + np.array([
                    0.11 * math.sin(dt * 1.9 + d["rot_phases"][0]),
                    0.04 * math.cos(dt * 2.4 + d["rot_phases"][1]),
                    0.08 * math.sin(dt * 1.6 + d["rot_phases"][2])
                ], dtype=np.float32)
            )
            pos_c[1] = ((pos_c[1] + 1.85) % 3.7) - 1.85
            rx = dt * d["rot_rates"][0] + d["rot_phases"][0]
            ry = dt * d["rot_rates"][1] + d["rot_phases"][1]
            rz = dt * d["rot_rates"][2] + d["rot_phases"][2]
            _emit_drift_petal(d, sc, pos_c, rx, ry, rz)

        if clock is None:
            _old_petal(1.0)
        else:
            w_c = clock["w"]
            if w_c < 1.0 - 1e-5:
                _old_petal(1.0 - w_c)
            if w_c > 1e-5:
                T_L = clock["T_L"]
                ph_c = clock["phase"]
                dt_tail = clock["dt_tail"]
                strat = clock.get("petal_strategy", "s1")
                n_x = _snap_cycles(1.9, T_L)
                n_y_osc = _snap_cycles(2.4, T_L)
                n_z = _snap_cycles(1.6, T_L)
                n_rx = _snap_cycles(d["rot_rates"][0], T_L)
                n_ry = _snap_cycles(d["rot_rates"][1], T_L)
                n_rz = _snap_cycles(d["rot_rates"][2], T_L)
                rx = n_rx * ph_c + d["rot_phases"][0]
                ry = n_ry * ph_c + d["rot_phases"][1]
                rz = n_rz * ph_c + d["rot_phases"][2]

                if strat == "s2":
                    vy = float(d["vel"][1])
                    n_wrap = max(1, int(round(abs(vy) * T_L / 3.7)))
                    H_i = abs(vy) * T_L / n_wrap
                    y_rel = (float(d["start_pos"][1]) + vy * dt_tail + 1.85) % H_i
                    y_pos = (y_rel / H_i) * 3.7 - 1.85
                    edge_fade = float(smootherstep(0.0, 0.14 * H_i, y_rel) * smootherstep(0.0, 0.14 * H_i, H_i - y_rel))
                    sc_new = d["scale"] * w_c * edge_fade
                else:
                    n_wrap = 1 if (d_idx % 3 != 0) else 2
                    vy_new = -n_wrap * 3.7 / T_L
                    y_rel = (float(d["start_pos"][1]) + vy_new * dt_tail + 1.85) % 3.7
                    y_pos = y_rel - 1.85
                    edge_fade = float(smootherstep(0.0, 0.35, y_rel) * smootherstep(0.0, 0.35, 3.7 - y_rel))
                    sc_new = d["scale"] * w_c * edge_fade

                pos_c = np.array([
                    float(d["start_pos"][0]) + 0.14 * math.sin(n_x * ph_c + d["rot_phases"][0]),
                    y_pos + 0.04 * math.cos(n_y_osc * ph_c + d["rot_phases"][1]),
                    float(d["start_pos"][2]) + 0.11 * math.sin(n_z * ph_c + d["rot_phases"][2]),
                ], dtype=np.float32)
                _emit_drift_petal(d, sc_new, pos_c, rx, ry, rz)

    # 4. Composite Depth-of-Field Layers (Section 8.1: 2 bg sigma=3.2, 1 fg sigma=2.4)
    if layers["bg"]["pts"] or layers["bg"]["pollen"]:
        rasterize_layer(
            canvas,
            layers["bg"]["pts"], layers["bg"]["z"], layers["bg"]["bgr"],
            layers["bg"]["pollen"]
        )
        canvas = cv2.GaussianBlur(canvas, (0, 0), sigmaX=3.2)

    rasterize_layer(
        canvas,
        layers["mid"]["pts"], layers["mid"]["z"], layers["mid"]["bgr"],
        layers["mid"]["pollen"]
    )

    if layers["fg"]["pts"]:
        fg_canvas = canvas.copy()
        rasterize_layer(
            fg_canvas,
            layers["fg"]["pts"], layers["fg"]["z"], layers["fg"]["bgr"],
            layers["fg"]["pollen"]
        )
        fg_blur = cv2.GaussianBlur(fg_canvas, (0, 0), sigmaX=2.4)
        mask_diff = np.any(fg_canvas != canvas, axis=-1)
        mask_float = cv2.GaussianBlur(mask_diff.astype(np.float32), (0, 0), sigmaX=2.0)[..., None]
        canvas = np.clip(canvas * (1.0 - mask_float) + fg_blur * mask_float, 0, 255).astype(np.uint8)

    # 4b. Soft studio shadow cast by the bouquet onto the backdrop (warm taupe, double-lobed)
    diff_m = np.abs(canvas.astype(np.int16) - bg_only.astype(np.int16)).max(axis=2)
    subj = (diff_m > 5).astype(np.float32)
    subj_f = cv2.GaussianBlur(subj, (0, 0), 0.8)
    hs = HEIGHT / 1080.0
    far = cv2.warpAffine(subj, np.float32([[1, 0, 24 * hs], [0, 1, 34 * hs]]), (WIDTH, HEIGHT))
    near = cv2.warpAffine(subj, np.float32([[1, 0, 9 * hs], [0, 1, 13 * hs]]), (WIDTH, HEIGHT))
    shade = 0.24 * cv2.GaussianBlur(far, (0, 0), 28 * hs) + 0.14 * cv2.GaussianBlur(near, (0, 0), 7 * hs)
    cov = np.clip(diff_m.astype(np.float32) / 24.0, 0.0, 1.0)          # tight, coverage-proportional subject mask (no pale ring)
    shade = np.clip(shade, 0.0, 0.45)[..., None] * (1.0 - cov[..., None])
    canvas = np.clip(canvas.astype(np.float32) * (1.0 - shade * np.array([0.95, 0.80, 0.62], dtype=np.float32)), 0, 255).astype(np.uint8)

    # 5. Wireframe Overlay (construction lines on the light studio)
    if wire_lines:
        wire_layer = np.zeros_like(canvas)
        wire_lines.sort(key=lambda item: item[1], reverse=True)
        for pts_sub, _, wc_bgr, thick in wire_lines:
            cv2.polylines(
                wire_layer, [pts_sub], isClosed=False, color=wc_bgr,
                thickness=thick, lineType=cv2.LINE_AA, shift=SHIFT
            )
        wl = wire_layer.astype(np.float32) / 255.0
        wm = wl.max(axis=2, keepdims=True)
        hue = wl / np.maximum(wm, 1e-4)
        wa = np.clip(wm * 1.6, 0.0, 1.0) * 0.30
        canvas = np.clip(canvas.astype(np.float32) * (1.0 - wa) + (hue * 0.72 * 255.0) * wa, 0, 255).astype(np.uint8)

    # 6. Atmospheric dust, growth sparkles and faint bokeh (alpha-composited so they read on a light studio)
    if clock is not None:
        assert len(wave_particles) == 0, f"Growth sparkles active in tail: {len(wave_particles)}"
    H_, W_ = canvas.shape[:2]
    dust_a = np.zeros((H_, W_), dtype=np.float32)
    rng_p = np.random.RandomState(108)
    n_ambient = 58
    amb_base = rng_p.uniform([-1.1, -1.7, -0.9], [1.1, 1.8, 0.8], size=(n_ambient, 3)).astype(np.float32)
    amb_phase = rng_p.uniform(0.0, 2.0 * math.pi, size=n_ambient)

    def _draw_dust_layer(layer_w, use_periodic):
        if layer_w <= 1e-5:
            return
        ap = amb_base.copy()
        if use_periodic:
            T_L = clock["T_L"]
            ph_c = clock["phase"]
            v_y = 3.5 / T_L
            n_dy = _snap_cycles(1.3, T_L)
            n_dx = _snap_cycles(1.0, T_L)
            n_tw = _snap_cycles(2.4, T_L)
            ap[:, 1] += v_y * clock["dt_tail"] + 0.07 * np.sin(n_dy * ph_c + amb_phase)
            ap[:, 1] = ((ap[:, 1] + 1.7) % 3.5) - 1.7
            ap[:, 0] += 0.09 * np.cos(n_dx * ph_c + amb_phase)
        else:
            ap[:, 1] += 0.14 * t + 0.07 * np.sin(t * 1.3 + amb_phase)
            ap[:, 1] = ((ap[:, 1] + 1.7) % 3.5) - 1.7
            ap[:, 0] += 0.09 * np.cos(t * 1.0 + amb_phase)

        asx, asy, azd, _ = project_points(ap, cam_rot, cam_target, cam_dist, fov_scale)
        for i in range(n_ambient):
            px, py = int(round(asx[i])), int(round(asy[i]))
            if 0 <= px < WIDTH and 0 <= py < HEIGHT:
                if use_periodic:
                    twinkle = max(0.0, (0.35 + 0.65 * math.sin(n_tw * ph_c + amb_phase[i]))) * bg_fade
                else:
                    twinkle = max(0.0, (0.35 + 0.65 * math.sin(t * 2.4 + amb_phase[i]))) * bg_fade
                rad = int(round((1.5 + 2.8 * (i % 3)) * (4.2 / max(2.2, azd[i]))))
                cv2.circle(dust_a, (px, py), max(1, rad), float(min(1.0, twinkle) * layer_w), -1, lineType=cv2.LINE_AA)

    if clock is None:
        _draw_dust_layer(1.0, False)
    else:
        _draw_dust_layer(1.0 - clock["w"], False)
        _draw_dust_layer(clock["w"], True)

    for px, py, bgr, rad in wave_particles[:240]:
        ix, iy = int(round(px)), int(round(py))
        if 0 <= ix < WIDTH and 0 <= iy < HEIGHT:
            cv2.circle(dust_a, (ix, iy), max(1, int(round(rad))), 0.95, -1, lineType=cv2.LINE_AA)

    dust_soft = 0.85 * cv2.GaussianBlur(dust_a, (0, 0), 1.4) + 0.55 * cv2.GaussianBlur(dust_a, (0, 0), 3.5)
    dust_alpha = np.clip(dust_soft * 0.70, 0.0, 0.80)[..., None]
    dust_col = np.array([112, 178, 226], dtype=np.float32)   # deep champagne-gold (BGR)
    canvas = np.clip(canvas.astype(np.float32) * (1.0 - dust_alpha) + dust_col * dust_alpha, 0, 255).astype(np.uint8)

    # Delicate out-of-focus bokeh discs (a few, very faint) for depth separation
    rng_b = np.random.RandomState(211)
    n_bokeh = 12
    bk_base = rng_b.uniform([-1.4, -1.9, -1.2], [1.4, 1.9, 0.9], size=(n_bokeh, 3)).astype(np.float32)
    bk_phase = rng_b.uniform(0.0, 2.0 * math.pi, size=n_bokeh)
    bk_gold = np.zeros((H_, W_), dtype=np.float32)
    bk_white = np.zeros((H_, W_), dtype=np.float32)

    def _draw_bokeh_layer(layer_w, use_periodic):
        if layer_w <= 1e-5:
            return
        bp = bk_base.copy()
        if use_periodic:
            T_L = clock["T_L"]
            ph_c = clock["phase"]
            v_bk = 3.8 / T_L
            n_by = _snap_cycles(0.9, T_L)
            n_btw = _snap_cycles(1.6, T_L)
            bp[:, 1] += v_bk * clock["dt_tail"] + 0.05 * np.sin(n_by * ph_c + bk_phase)
        else:
            bp[:, 1] += 0.08 * t + 0.05 * np.sin(t * 0.9 + bk_phase)
        bp[:, 1] = ((bp[:, 1] + 1.9) % 3.8) - 1.9
        bsx, bsy, bzd, _ = project_points(bp, cam_rot, cam_target, cam_dist, fov_scale)
        for i in range(n_bokeh):
            bx, by = int(round(bsx[i])), int(round(bsy[i]))
            if 0 <= bx < WIDTH and 0 <= by < HEIGHT:
                if use_periodic:
                    twinkle = (0.50 + 0.50 * math.sin(n_btw * ph_c + bk_phase[i])) * bg_fade
                else:
                    twinkle = (0.50 + 0.50 * math.sin(t * 1.6 + bk_phase[i])) * bg_fade
                r_orb = int(round((10.0 + (i % 4) * 4.0) * (HEIGHT / 1080.0)))
                cv2.circle(bk_gold if i % 4 == 0 else bk_white, (bx, by), r_orb, float(0.30 * twinkle * layer_w), -1, lineType=cv2.LINE_AA)

    if clock is None:
        _draw_bokeh_layer(1.0, False)
    else:
        _draw_bokeh_layer(1.0 - clock["w"], False)
        _draw_bokeh_layer(clock["w"], True)
    bk_gold = cv2.GaussianBlur(bk_gold, (0, 0), 6.0)[..., None]
    bk_white = cv2.GaussianBlur(bk_white, (0, 0), 6.0)[..., None]
    cf = canvas.astype(np.float32)
    cf = cf * (1.0 - bk_gold) + np.array([150, 205, 236], dtype=np.float32) * bk_gold
    cf = cf * (1.0 - bk_white) + np.array([255, 252, 248], dtype=np.float32) * bk_white
    canvas = np.clip(cf, 0, 255).astype(np.uint8)

    # Pollen glow: soft additive champagne light concentrated at the flower centres
    if pollen_glow:
        pg = np.zeros_like(canvas)
        for gx, gy, gr, ga in pollen_glow:
            ix, iy = int(round(gx)), int(round(gy))
            if 0 <= ix < WIDTH and 0 <= iy < HEIGHT:
                c = (int(95 * ga), int(205 * ga), int(255 * ga))
                cv2.circle(pg, (ix, iy), max(1, int(round(gr))), c, -1, lineType=cv2.LINE_AA)
        pg_soft = cv2.GaussianBlur(pg, (0, 0), 3.2)
        pg_wide = cv2.GaussianBlur(pg, (0, 0), 9.0)
        canvas = cv2.addWeighted(canvas, 1.0, pg_soft, 0.75, 0.0)
        canvas = cv2.addWeighted(canvas, 1.0, pg_wide, 0.55, 0.0)

    # 7. Subtle optical highlight bloom (true highlights only; background excluded)
    bright = np.maximum(canvas.astype(np.float32) - 226.0, 0.0) * subj_f[..., None]   # subject highlights only
    bloom = cv2.GaussianBlur(bright, (0, 0), sigmaX=14.0)
    canvas = np.clip(canvas.astype(np.float32) + 0.30 * bloom, 0, 255).astype(np.uint8)

    if SHOW_HUD:
        draw_botanical_hud(canvas, t)

    return canvas


def draw_botanical_hud(canvas, t):
    hud_alpha = smootherstep(0.3, 1.2, t) * (1.0 - 0.40 * smootherstep(15.0, 16.8, t))
    if hud_alpha <= 0.02:
        return

    overlay = canvas.copy()
    c_main = (240, 230, 220)
    c_accent = (245, 195, 145)
    c_muted = (168, 155, 145)

    cv2.putText(
        overlay, "ROSA  //  RED HYBRID-TEA BOUQUET", (68, 118),
        cv2.FONT_HERSHEY_SIMPLEX, 0.74, c_main, 2, cv2.LINE_AA
    )
    cv2.putText(
        overlay, "3D PROCEDURAL BOTANICAL SPECIMEN  //  30-PETAL SPIRAL ANTHESIS", (68, 152),
        cv2.FONT_HERSHEY_SIMPLEX, 0.41, c_muted, 1, cv2.LINE_AA
    )
    cv2.line(overlay, (68, 172), (450, 172), (85, 105, 125), 1, cv2.LINE_AA)

    if t < 3.0:
        stage_str = "STAGE 01 // THORNED STEM & COMPOUND LEAF GROWTH"
        eq_str = "B(u,v) : Cubic Bezier Parallel Transport + Pinnate Foliage"
    elif t < 6.0:
        stage_str = "STAGE 02 // SEPAL-WRAPPED POINTED BUD FORMATION"
        eq_str = "H(u) : Closed Convolute Spiral + Velvet Sheen"
    elif t < 9.0:
        stage_str = "STAGE 03 // SEPALS PEEL, GUARD PETALS REFLEX, SPIRAL OPENS"
        eq_str = "P(u,v) : Whorl-Staggered K-Pose Opening + Radial Veins"
    elif t < 13.0:
        stage_str = "STAGE 04 // PETAL SETTLING, HEART LOOSENS, DEW GLINTS"
        eq_str = "Whorl Easing + Subsurface Rim Glow + Dew Beads"
    else:
        stage_str = "STAGE 05 // FULL BLOOM, SATIN RIBBON & DRIFTING PETALS"
        eq_str = "3D Depth-of-Field Orbit + Anisotropic Satin + Petal Drift"

    y_bot = HEIGHT - 135
    cv2.putText(
        overlay, stage_str, (68, y_bot),
        cv2.FONT_HERSHEY_SIMPLEX, 0.46, c_accent, 1, cv2.LINE_AA
    )
    cv2.putText(
        overlay, eq_str, (68, y_bot + 28),
        cv2.FONT_HERSHEY_SIMPLEX, 0.39, c_muted, 1, cv2.LINE_AA
    )

    prog = min(1.0, t / DURATION)
    bar_w = WIDTH - 136
    cv2.rectangle(overlay, (68, y_bot + 46), (68 + bar_w, y_bot + 50), (45, 50, 68), -1)
    cv2.rectangle(
        overlay, (68, y_bot + 46), (68 + int(bar_w * prog), y_bot + 50),
        (235, 195, 135), -1
    )

    cv2.addWeighted(overlay, hud_alpha * 0.82, canvas, 1.0 - hud_alpha * 0.82, 0.0, dst=canvas)


# ============================================================================
# SELF-TEST: connectivity / growth-sync acceptance checks
# ============================================================================
def run_selftest(verbose=True):
    """Acceptance test: every rose head is geometrically attached to its stem (stem -> neck -> hip -> sepals -> petals),
    the neck closes in a dome (no open tube ends), and growth timing never shows a head before its peduncle finished."""
    init_worker(WIDTH, HEIGHT, False, STUDIO_STYLE)
    fails = []
    for hi, reg in enumerate(HEAD_REGISTRY):
        sc, R, A, neck, stem = reg["sc"], reg["R"], reg["A"], reg["neck"], reg["stem"]
        name = f"head{hi:02d}({reg['kind']})"
        s0 = neck.P[0].mean(axis=0)
        if reg["terminal"]:
            d = float(np.linalg.norm(s0 - stem.P[-1].mean(axis=0)))
            if d > 0.012:
                fails.append(f"{name}: neck start is {d:.3f} from stem tip")
        else:
            cl = stem.P.mean(axis=1)
            d = float(np.min(np.linalg.norm(cl - s0, axis=1)))
            if d > 0.03:
                fails.append(f"{name}: neck start {d:.3f} off the stem centre-line")
        e0 = neck.P[-1].mean(axis=0)
        d = float(np.linalg.norm(e0 - R))
        if d > 0.045 * sc:
            fails.append(f"{name}: neck end {d:.3f} from receptacle R")
        seg = neck.P[-1].mean(axis=0) - neck.P[-4].mean(axis=0)
        cosang = float(np.dot(seg / max(np.linalg.norm(seg), 1e-8), A))
        if cosang < 0.90:
            fails.append(f"{name}: neck not coaxial with flower axis (cos={cosang:.2f})")
        rad_end = float(np.max(np.linalg.norm(neck.P[-1] - neck.P[-1].mean(axis=0), axis=1)))
        if rad_end > 0.008:
            fails.append(f"{name}: neck tube open at the end (radius {rad_end:.3f})")
        for el in reg["sepals"] + reg["petals"]:
            P0 = el.P_states[0] if el.P_states is not None else el.P
            base = P0[0].mean(axis=0)
            if float(np.linalg.norm(base - R)) > 0.14 * sc:
                fails.append(f"{name}: a {el.material} base is {np.linalg.norm(base - R):.3f} from R")
                break
        t_neck_done = neck.surf_t1
        first = min(e.surf_t0 for e in reg["sepals"] + reg["petals"])
        if first < t_neck_done - 0.16:
            fails.append(f"{name}: head appears {t_neck_done - first:.2f}s before its neck finishes")
        t_stem_done = stem.surf_t1
        if neck.surf_t0 < t_stem_done - 0.55:
            fails.append(f"{name}: neck starts before supporting stem is mostly grown")
    n_ok = len(HEAD_REGISTRY) - len(set(f.split(':')[0] for f in fails))
    if verbose:
        print(f"Connectivity self-test: {n_ok}/{len(HEAD_REGISTRY)} heads fully attached and growth-synced", flush=True)
        for f in fails:
            print("  FAIL", f, flush=True)
    return fails


# ============================================================================
# CLI ENTRY POINT (PREVIEW SHEETS, RESUMABLE CHUNKED RENDER, ENCODE CONTRACT)
# ============================================================================
FRAMES_DIR = None


def render_preview_keyframes(out_dir, times=None):
    os.makedirs(out_dir, exist_ok=True)
    init_worker(WIDTH, HEIGHT, SHOW_HUD, STUDIO_STYLE)
    # bud / half-open / full bloom / ribbon (+ foliage and reveal)
    test_times = times or [4.5, 7.6, 9.8, 12.5, 15.0, 17.8]
    aspect_tag = f"{WIDTH}x{HEIGHT}"
    for sec in test_times:
        f_idx = int(round((sec / DURATION) * (TOTAL_FRAMES - 1)))
        t0 = time.time()
        img = render_frame(f_idx, TOTAL_FRAMES)
        out_path = os.path.join(out_dir, f"preview_{aspect_tag}_{sec:.1f}s.png")
        cv2.imwrite(out_path, img)
        print(f"Rendered {out_path} in {time.time() - t0:.2f}s", flush=True)


def find_ffmpeg_binary():
    local_binary = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ffmpeg.exe")
    if os.path.isfile(local_binary):
        return local_binary
    which_bin = shutil.which("ffmpeg")
    if which_bin:
        return which_bin
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        pass
    return None


def _frame_path(i):
    return os.path.join(FRAMES_DIR, f"f_{i:04d}.png")


def _png_ok(path):
    try:
        if os.path.getsize(path) < 2000:
            return False
        with open(path, "rb") as fh:
            fh.seek(-12, os.SEEK_END)
            return b"IEND" in fh.read()
    except OSError:
        return False


TAIL_CFG = None


def init_tail_worker(w, h, show_hud, style, bridge_sec, loop_sec, petal_strategy, frames_dir):
    global TAIL_CFG, FRAMES_DIR
    init_worker(w, h, show_hud, style)
    TAIL_CFG = (float(bridge_sec), float(loop_sec), str(petal_strategy))
    FRAMES_DIR = frames_dir


def render_and_save(i):
    img = render_frame(i)
    tmp = _frame_path(i) + ".tmp.png"
    cv2.imwrite(tmp, img, [cv2.IMWRITE_PNG_COMPRESSION, 1])
    os.replace(tmp, _frame_path(i))
    return i


def render_tail_and_save(k):
    bridge_sec, loop_sec, petal_strategy = TAIL_CFG
    img = render_tail_frame(k, bridge_sec=bridge_sec, loop_sec=loop_sec, petal_strategy=petal_strategy)
    tmp = _frame_path(k) + ".tmp.png"
    cv2.imwrite(tmp, img, [cv2.IMWRITE_PNG_COMPRESSION, 1])
    os.replace(tmp, _frame_path(k))
    return k


def render_full_video(output_mp4, max_frames=None, keep_frames=False):
    """Resumable chunked render: frames are written as PNGs (atomic rename, existing frames are skipped), then encoded
    to a temp MP4 that replaces the final file only after ffmpeg exits cleanly (an interrupted encode is never published)."""
    global FRAMES_DIR
    ffmpeg_bin = find_ffmpeg_binary()
    if not ffmpeg_bin:
        raise RuntimeError("ffmpeg not found (needed for the H.264 CRF 18 all-intra encode contract)")
    target = TOTAL_FRAMES if max_frames is None else min(TOTAL_FRAMES, max_frames)
    FRAMES_DIR = os.path.splitext(output_mp4)[0] + f"_frames_{WIDTH}x{HEIGHT}"
    os.makedirs(FRAMES_DIR, exist_ok=True)
    for fn in os.listdir(FRAMES_DIR):                       # drop half-written leftovers
        if fn.endswith(".tmp.png"):
            os.remove(os.path.join(FRAMES_DIR, fn))
    todo = [i for i in range(target) if not (os.path.isfile(_frame_path(i)) and _png_ok(_frame_path(i)))]
    print(f"Rendering {len(todo)} missing of {target} frames at {WIDTH}x{HEIGHT} ({FPS} fps, {DURATION:.1f}s) "
          f"[{target - len(todo)} already on disk]", flush=True)
    t_start = time.time()
    workers = min(8, os.cpu_count() or 1)
    done = 0
    if todo:
        if workers > 1:
            with mp.Pool(processes=workers, initializer=init_worker, initargs=(WIDTH, HEIGHT, SHOW_HUD, STUDIO_STYLE)) as pool:
                for _ in pool.imap_unordered(render_and_save, todo, chunksize=2):
                    done += 1
                    if done % 10 == 0 or done == len(todo):
                        el = time.time() - t_start
                        print(f"[{done:3d}/{len(todo)}] {done / max(el, 1e-4):5.2f} fps | elapsed {el:6.1f}s | ETA {(len(todo) - done) / max(done / max(el, 1e-4), 1e-4):6.1f}s", flush=True)
        else:
            init_worker(WIDTH, HEIGHT, SHOW_HUD, STUDIO_STYLE)
            for i in todo:
                render_and_save(i)
                done += 1
                if done % 10 == 0 or done == len(todo):
                    el = time.time() - t_start
                    print(f"[{done:3d}/{len(todo)}] {done / max(el, 1e-4):5.2f} fps | elapsed {el:6.1f}s | ETA {(len(todo) - done) / max(done / max(el, 1e-4), 1e-4):6.1f}s", flush=True)
    # encode contract: H.264, CRF 18, all-intra (-g 1, no B-frames), yuv420p, +faststart
    tmp_mp4 = output_mp4 + ".part.mp4"
    cmd = [ffmpeg_bin, "-y", "-loglevel", "error", "-framerate", str(FPS), "-i", os.path.join(FRAMES_DIR, "f_%04d.png"),
           "-frames:v", str(target), "-c:v", "libx264", "-preset", "medium", "-pix_fmt", "yuv420p", "-crf", "18",
           "-g", "1", "-bf", "0", "-movflags", "+faststart", tmp_mp4]
    r = subprocess.run(cmd, stderr=subprocess.PIPE)
    if r.returncode != 0:
        if os.path.exists(tmp_mp4):
            os.remove(tmp_mp4)
        print(r.stderr.decode("utf-8", errors="replace"), flush=True)
        raise RuntimeError(f"FFmpeg encoding failed with exit code {r.returncode}")
    os.replace(tmp_mp4, output_mp4)
    # motion statistics (mean absolute difference between consecutive frames)
    prev, mx, worst = None, 0.0, -1
    for i in range(target):
        im = cv2.imread(_frame_path(i)).astype(np.float32)
        if prev is not None:
            d = float(np.mean(np.abs(im - prev)))
            if d > mx:
                mx, worst = d, i
        prev = im
    print(f"Motion stats: max consecutive-frame mean abs diff = {mx:.3f} (frame {worst})", flush=True)
    size_mb = os.path.getsize(output_mp4) / (1024.0 * 1024.0)
    print(f"Render complete: {output_mp4} ({size_mb:.2f} MB in {time.time() - t_start:.1f}s)", flush=True)
    if not keep_frames and os.environ.get("ROSE_KEEP_FRAMES", "1") == "0":
        shutil.rmtree(FRAMES_DIR, ignore_errors=True)


def render_tail_video(output_mp4, bridge_sec=3.0, loop_sec=16.0, petal_strategy="s1", max_frames=None, keep_frames=False):
    """Render seamless periodic tail (bridge + loop), GOP-encode with keyframe at loopStart, and run Section 6.5 quality gates."""
    global FRAMES_DIR
    ffmpeg_bin = find_ffmpeg_binary()
    if not ffmpeg_bin:
        raise RuntimeError("ffmpeg not found")
    total_tail = int(round((bridge_sec + loop_sec) * FPS))
    target = total_tail if max_frames is None else min(total_tail, max_frames)
    FRAMES_DIR = os.path.splitext(output_mp4)[0] + f"_frames_{WIDTH}x{HEIGHT}"
    os.makedirs(FRAMES_DIR, exist_ok=True)
    for fn in os.listdir(FRAMES_DIR):
        if fn.endswith(".tmp.png"):
            os.remove(os.path.join(FRAMES_DIR, fn))
    todo = [i for i in range(target) if not (os.path.isfile(_frame_path(i)) and _png_ok(_frame_path(i)))]
    print(f"Rendering {len(todo)} missing of {target} tail frames ({bridge_sec:.1f}s bridge + {loop_sec:.1f}s loop, strat={petal_strategy}) "
          f"at {WIDTH}x{HEIGHT} ({FPS} fps) [{target - len(todo)} on disk]", flush=True)
    t_start = time.time()
    workers = min(8, os.cpu_count() or 1)
    done = 0
    if todo:
        if workers > 1:
            with mp.Pool(processes=workers, initializer=init_tail_worker,
                         initargs=(WIDTH, HEIGHT, SHOW_HUD, STUDIO_STYLE, bridge_sec, loop_sec, petal_strategy, FRAMES_DIR)) as pool:
                for _ in pool.imap_unordered(render_tail_and_save, todo, chunksize=2):
                    done += 1
                    if done % 10 == 0 or done == len(todo):
                        el = time.time() - t_start
                        rate = done / max(el, 1e-4)
                        print(f"[{done:3d}/{len(todo)}] {rate:5.2f} fps | elapsed {el:6.1f}s | ETA {(len(todo) - done) / max(rate, 1e-4):6.1f}s", flush=True)
        else:
            init_tail_worker(WIDTH, HEIGHT, SHOW_HUD, STUDIO_STYLE, bridge_sec, loop_sec, petal_strategy, FRAMES_DIR)
            for i in todo:
                render_tail_and_save(i)
                done += 1
                if done % 10 == 0 or done == len(todo):
                    el = time.time() - t_start
                    rate = done / max(el, 1e-4)
                    print(f"[{done:3d}/{len(todo)}] {rate:5.2f} fps | elapsed {el:6.1f}s | ETA {(len(todo) - done) / max(rate, 1e-4):6.1f}s", flush=True)

    # Encode contract: GOP-encoded (-crf 20 -g 30 -bf 0), keyframe forced at loopStart
    tmp_mp4 = output_mp4 + ".part.mp4"
    cmd = [
        ffmpeg_bin, "-y", "-loglevel", "error", "-framerate", str(FPS),
        "-i", os.path.join(FRAMES_DIR, "f_%04d.png"),
        "-frames:v", str(target), "-c:v", "libx264", "-preset", "medium",
        "-pix_fmt", "yuv420p", "-crf", "20", "-g", "30", "-bf", "0",
        "-force_key_frames", f"{bridge_sec:.6f}",
        "-movflags", "+faststart", tmp_mp4
    ]
    r = subprocess.run(cmd, stderr=subprocess.PIPE)
    if r.returncode != 0:
        if os.path.exists(tmp_mp4):
            os.remove(tmp_mp4)
        print(r.stderr.decode("utf-8", errors="replace"), flush=True)
        raise RuntimeError(f"FFmpeg tail encoding failed with exit code {r.returncode}")
    os.replace(tmp_mp4, output_mp4)

    # Section 6.5 Quality Gates
    init_tail_worker(WIDTH, HEIGHT, SHOW_HUD, STUDIO_STYLE, bridge_sec, loop_sec, petal_strategy, FRAMES_DIR)
    intro_last = render_frame(TOTAL_FRAMES - 1, TOTAL_FRAMES).astype(np.float32)
    tail_first = cv2.imread(_frame_path(0)).astype(np.float32)
    mad_join = float(np.mean(np.abs(tail_first - intro_last)))

    mads = []
    prev = tail_first
    for i in range(1, target):
        im = cv2.imread(_frame_path(i)).astype(np.float32)
        mads.append(float(np.mean(np.abs(im - prev))))
        prev = im

    loop_start_idx = min(target - 1, int(round(bridge_sec * FPS)))
    loop_mads = mads[max(0, loop_start_idx - 1):] or mads
    median_loop_mad = float(np.median(loop_mads))
    max_tail_mad = float(max(mads)) if mads else 0.0

    mad_wrap = 0.0
    if target == total_tail and loop_start_idx < target:
        im_loop_start = cv2.imread(_frame_path(loop_start_idx)).astype(np.float32)
        im_last = cv2.imread(_frame_path(target - 1)).astype(np.float32)
        mad_wrap = float(np.mean(np.abs(im_loop_start - im_last)))

    limit_seam = 1.3 * max(median_loop_mad, 1e-4)
    gate_join = mad_join <= limit_seam
    gate_wrap = (mad_wrap <= limit_seam) if target == total_tail else True
    gate_spike = max_tail_mad <= 2.0
    overall = gate_join and gate_wrap and gate_spike
    print(
        f"QA [{'PASS' if overall else 'FAIL'}]: median_loop_mad={median_loop_mad:.3f} | "
        f"join_mad={mad_join:.3f} ({'OK' if gate_join else 'FAIL'} <= {limit_seam:.3f}) | "
        f"wrap_mad={mad_wrap:.3f} ({'OK' if gate_wrap else 'FAIL'} <= {limit_seam:.3f}) | "
        f"max_tail_mad={max_tail_mad:.3f} ({'OK' if gate_spike else 'FAIL'} <= 2.0)",
        flush=True,
    )
    size_mb = os.path.getsize(output_mp4) / (1024.0 * 1024.0)
    print(f"Tail render complete: {output_mp4} ({size_mb:.2f} MB in {time.time() - t_start:.1f}s)", flush=True)
    if not keep_frames and os.environ.get("ROSE_KEEP_FRAMES", "1") == "0":
        shutil.rmtree(FRAMES_DIR, ignore_errors=True)
    return overall


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="Procedural 3D Red Rose Bouquet Animation Renderer (v3.1.0)")
    parser.add_argument("--aspect", choices=["portrait", "landscape"], default="portrait",
                        help="Render aspect ratio: portrait (1080x1920, default) or landscape (1920x1080)")
    parser.add_argument("--preview", action="store_true", help="Render preview keyframe images to ./previews/")
    parser.add_argument("--at", type=str, default=None, help="Comma-separated preview times in seconds (with --preview)")
    parser.add_argument("--frames", type=int, default=None, help="Render only first N frames")
    parser.add_argument("--out", type=str, default=None, help="Output MP4 filename")
    parser.add_argument("--hud", action="store_true", help="Draw botanical specimen telemetry overlay")
    parser.add_argument("--backdrop", choices=["ivory", "pearl", "champagne"], default="ivory",
                        help="Light studio backdrop treatment (default: ivory)")
    parser.add_argument("--dew", action=argparse.BooleanOptionalAction, default=True,
                        help="Dew droplet glints on near heads (default on; --no-dew to disable)")
    parser.add_argument("--selftest", action="store_true", help="Run the head-to-stem connectivity / growth-sync test")
    parser.add_argument("--tail", action="store_true", help="Render seamless periodic tail clip (bridge + loop)")
    parser.add_argument("--bridge", type=float, default=3.0, help="Bridge duration in seconds (default: 3.0)")
    parser.add_argument("--loop", type=float, default=16.0, help="Periodic loop duration in seconds (default: 16.0)")
    parser.add_argument("--petal-strategy", choices=["s1", "s2"], default="s1",
                        help="Drifting petal periodicity strategy: s1 (speed-snap) or s2 (fade-at-wrap)")
    args = parser.parse_args()

    if args.aspect == "portrait":
        WIDTH, HEIGHT = 1080, 1920
    else:
        WIDTH, HEIGHT = 1920, 1080

    SHOW_HUD = args.hud
    STUDIO_STYLE = args.backdrop
    DEW_ENABLED = args.dew

    if args.selftest:
        sys.exit(1 if run_selftest() else 0)
    elif args.preview:
        out_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "previews")
        render_preview_keyframes(out_dir, [float(x) for x in args.at.split(",")] if args.at else None)
    elif args.tail:
        out_name = args.out or f"rose_tail_{args.aspect}.mp4"
        out_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), out_name)
        ok = render_tail_video(
            out_path,
            bridge_sec=args.bridge,
            loop_sec=args.loop,
            petal_strategy=args.petal_strategy,
            max_frames=args.frames,
        )
        sys.exit(0 if ok else 1)
    else:
        out_name = args.out or (f"rose_{args.aspect}.mp4")
        out_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), out_name)
        render_full_video(out_path, max_frames=args.frames)
