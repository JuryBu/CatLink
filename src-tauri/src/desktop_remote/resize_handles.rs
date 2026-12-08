use super::window_chrome::{ScreenRect, TOOLBAR_COLLAPSED_LOGICAL_W};

#[cfg_attr(not(windows), allow(dead_code))]
pub const RESIZE_MIN_WIDTH: i32 = 480;
#[cfg_attr(not(windows), allow(dead_code))]
pub const RESIZE_MIN_HEIGHT: i32 = 270;
#[cfg_attr(not(windows), allow(dead_code))]
pub const RESIZE_MIN_VISIBLE_PX: i32 = 120;

/// Eight transparent border and corner hit zones surrounding the borderless remote window.
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum ResizeEdge {
    Left = 0,
    Right = 1,
    Top = 2,
    Bottom = 3,
    TopLeft = 4,
    TopRight = 5,
    BottomLeft = 6,
    BottomRight = 7,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl ResizeEdge {
    pub const ALL: [Self; 8] = [
        Self::Left,
        Self::Right,
        Self::Top,
        Self::Bottom,
        Self::TopLeft,
        Self::TopRight,
        Self::BottomLeft,
        Self::BottomRight,
    ];

    pub const fn index(self) -> usize {
        self as usize
    }

    pub const fn from_index(idx: usize) -> Option<Self> {
        match idx {
            0 => Some(Self::Left),
            1 => Some(Self::Right),
            2 => Some(Self::Top),
            3 => Some(Self::Bottom),
            4 => Some(Self::TopLeft),
            5 => Some(Self::TopRight),
            6 => Some(Self::BottomLeft),
            7 => Some(Self::BottomRight),
            _ => None,
        }
    }

    pub const fn moves_left(self) -> bool {
        matches!(self, Self::Left | Self::TopLeft | Self::BottomLeft)
    }

    pub const fn moves_right(self) -> bool {
        matches!(self, Self::Right | Self::TopRight | Self::BottomRight)
    }

    pub const fn moves_top(self) -> bool {
        matches!(self, Self::Top | Self::TopLeft | Self::TopRight)
    }

    pub const fn moves_bottom(self) -> bool {
        matches!(self, Self::Bottom | Self::BottomLeft | Self::BottomRight)
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn normalize_scale(scale: f64) -> f64 {
    if scale.is_finite() && scale > 0.25 {
        scale.clamp(0.5, 4.0)
    } else {
        1.0
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn compute_edge_and_corner_metrics(scale: f64) -> (i32, i32, i32, i32) {
    let s = normalize_scale(scale);
    let edge_px = (7.0 * s).round().clamp(6.0, 14.0) as i32;
    let corner_px = (14.0 * s).round().clamp(12.0, 26.0) as i32;
    let edge_out = ((3.0 * s).round() as i32).clamp(2, (edge_px - 3).max(2));
    let edge_in = (edge_px - edge_out).max(1);
    (edge_px, corner_px, edge_out, edge_in)
}

/// Computes the 8 non-overlapping physical-pixel hit rectangles (4 edges + 4 corners) around
/// `win_rect` scaled for `scale`.
///
/// Corners extend 2px outside the window corner and span `corner_px x corner_px`.
/// Edges fill the exact span between corners, extending ~3px outside and ~4px inside at 100% DPI
/// so the top handle never intrudes into the expanded floating toolbar capsule.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn compute_resize_handle_rects(win_rect: ScreenRect, scale: f64) -> [(ResizeEdge, ScreenRect); 8] {
    let (_edge_px, corner_px, edge_out, edge_in) = compute_edge_and_corner_metrics(scale);
    let corner_out = 2;

    let w = win_rect.width().max(1);
    let h = win_rect.height().max(1);
    let eff_corner_x = corner_px.min((w / 2).max(1));
    let eff_corner_y = corner_px.min((h / 2).max(1));

    let l = win_rect.left;
    let t = win_rect.top;
    let r = l.saturating_add(w);
    let b = t.saturating_add(h);

    let top_left = ScreenRect {
        left: l.saturating_sub(corner_out),
        top: t.saturating_sub(corner_out),
        right: l.saturating_sub(corner_out).saturating_add(eff_corner_x),
        bottom: t.saturating_sub(corner_out).saturating_add(eff_corner_y),
    };
    let top_right = ScreenRect {
        left: r.saturating_add(corner_out).saturating_sub(eff_corner_x),
        top: t.saturating_sub(corner_out),
        right: r.saturating_add(corner_out),
        bottom: t.saturating_sub(corner_out).saturating_add(eff_corner_y),
    };
    let bottom_left = ScreenRect {
        left: l.saturating_sub(corner_out),
        top: b.saturating_add(corner_out).saturating_sub(eff_corner_y),
        right: l.saturating_sub(corner_out).saturating_add(eff_corner_x),
        bottom: b.saturating_add(corner_out),
    };
    let bottom_right = ScreenRect {
        left: r.saturating_add(corner_out).saturating_sub(eff_corner_x),
        top: b.saturating_add(corner_out).saturating_sub(eff_corner_y),
        right: r.saturating_add(corner_out),
        bottom: b.saturating_add(corner_out),
    };

    let h_left = top_left.right.min(top_right.left);
    let h_right = top_left.right.max(top_right.left);
    let v_top = top_left.bottom.min(bottom_left.top);
    let v_bottom = top_left.bottom.max(bottom_left.top);

    let left = ScreenRect {
        left: l.saturating_sub(edge_out),
        top: v_top,
        right: l.saturating_add(edge_in),
        bottom: v_bottom,
    };
    let right = ScreenRect {
        left: r.saturating_sub(edge_in),
        top: v_top,
        right: r.saturating_add(edge_out),
        bottom: v_bottom,
    };
    let top = ScreenRect {
        left: h_left,
        top: t.saturating_sub(edge_out),
        right: h_right,
        bottom: t.saturating_add(edge_in),
    };
    let bottom = ScreenRect {
        left: h_left,
        top: b.saturating_sub(edge_in),
        right: h_right,
        bottom: b.saturating_add(edge_out),
    };

    [
        (ResizeEdge::Left, left),
        (ResizeEdge::Right, right),
        (ResizeEdge::Top, top),
        (ResizeEdge::Bottom, bottom),
        (ResizeEdge::TopLeft, top_left),
        (ResizeEdge::TopRight, top_right),
        (ResizeEdge::BottomLeft, bottom_left),
        (ResizeEdge::BottomRight, bottom_right),
    ]
}

/// Computes the local-coordinate exclusion cutout inside the `Top` resize handle window so the
/// centered collapsed toolbar capsule (1px below window top) always receives mouse hover cleanly,
/// while preserving the exterior 3px resize strip above the window edge.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn compute_top_handle_pill_exclusion(
    win_rect: ScreenRect,
    top_handle_rect: ScreenRect,
    scale: f64,
) -> Option<ScreenRect> {
    let s = normalize_scale(scale);
    let (_, _, edge_out, _) = compute_edge_and_corner_metrics(s);
    let handle_w = top_handle_rect.width();
    let handle_h = top_handle_rect.height();
    if handle_w <= 0 || handle_h <= edge_out {
        return None;
    }

    let pill_w = ((TOOLBAR_COLLAPSED_LOGICAL_W * s).round() as i32).saturating_add(8);
    if handle_w <= pill_w.saturating_add(16) {
        return None;
    }

    let win_center_x = win_rect.left.saturating_add(win_rect.width() / 2);
    let local_center_x = win_center_x.saturating_sub(top_handle_rect.left);
    let ex_left = local_center_x.saturating_sub(pill_w / 2).clamp(0, handle_w);
    let ex_right = local_center_x
        .saturating_add((pill_w + 1) / 2)
        .clamp(0, handle_w);

    if ex_right > ex_left {
        Some(ScreenRect {
            left: ex_left,
            top: edge_out,
            right: ex_right,
            bottom: handle_h,
        })
    } else {
        None
    }
}

/// Computes physical-pixel minimum `(min_width, min_height)` from logical `480x270` scaled by
/// `scale`, ensuring the expanded 440px logical floating toolbar capsule is never clipped at
/// 125%/150%/200% DPI while remaining bounded by `work_rect` on compact displays.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn compute_scaled_min_size(scale: f64, work_rect: ScreenRect) -> (i32, i32) {
    let s = normalize_scale(scale);
    let scaled_w = (f64::from(RESIZE_MIN_WIDTH) * s).round() as i32;
    let scaled_h = (f64::from(RESIZE_MIN_HEIGHT) * s).round() as i32;
    let mut min_w = scaled_w.max(RESIZE_MIN_WIDTH);
    let mut min_h = scaled_h.max(RESIZE_MIN_HEIGHT);
    if work_rect.is_valid() {
        let work_w = work_rect.width().max(1);
        let work_h = work_rect.height().max(1);
        min_w = min_w.min(work_w);
        min_h = min_h.min(work_h);
    }
    (min_w.max(1), min_h.max(1))
}

/// Computes the next window bounding rectangle when dragging `edge` by physical delta `(dx, dy)`
/// from `start_rect` within `work_rect`, using default `RESIZE_MIN_WIDTH x RESIZE_MIN_HEIGHT`
/// (`480x270`) minimum dimensions.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn compute_resized_window_rect(
    start_rect: ScreenRect,
    edge: ResizeEdge,
    dx: i32,
    dy: i32,
    work_rect: ScreenRect,
    lock_aspect: bool,
) -> ScreenRect {
    compute_resized_window_rect_with_min(
        start_rect,
        edge,
        dx,
        dy,
        work_rect,
        lock_aspect,
        RESIZE_MIN_WIDTH,
        RESIZE_MIN_HEIGHT,
    )
}

/// Computes the next window bounding rectangle when dragging `edge` by physical delta `(dx, dy)`
/// from `start_rect` within `work_rect` with explicit physical minimum dimensions
/// `(min_width, min_height)`.
///
/// Guarantees:
/// - Minimum dimensions are strictly `min_width x min_height` with the opposite edge/corner
///   anchored when shrinking.
/// - Coordinates stay within `work_rect` bounds (preserving any existing extension into adjacent
///   monitors, including upper secondary monitors) and retain at least `RESIZE_MIN_VISIBLE_PX`
///   (120px) visible inside `work_rect`.
/// - When `lock_aspect` is `true` (e.g. Shift held), scales proportionally to `start_rect`'s
///   original aspect ratio so 16:9 streams resize with zero letterbox bars.
#[allow(clippy::too_many_arguments)]
#[cfg_attr(not(windows), allow(dead_code))]
pub fn compute_resized_window_rect_with_min(
    start_rect: ScreenRect,
    edge: ResizeEdge,
    dx: i32,
    dy: i32,
    work_rect: ScreenRect,
    lock_aspect: bool,
    min_width: i32,
    min_height: i32,
) -> ScreenRect {
    let min_w = min_width.max(1);
    let min_h = min_height.max(1);
    let start_w = start_rect.width().max(min_w);
    let start_h = start_rect.height().max(min_h);
    let base = ScreenRect {
        left: start_rect.left,
        top: start_rect.top,
        right: start_rect.left.saturating_add(start_w),
        bottom: start_rect.top.saturating_add(start_h),
    };

    let work_valid = work_rect.is_valid();
    let work_w = if work_valid {
        work_rect.width().max(1)
    } else {
        start_w
    };
    let work_h = if work_valid {
        work_rect.height().max(1)
    } else {
        start_h
    };
    let min_vis_x = RESIZE_MIN_VISIBLE_PX.min(work_w);
    let min_vis_y = RESIZE_MIN_VISIBLE_PX.min(work_h);

    let min_left_bound = if work_valid {
        work_rect.left.min(base.left)
    } else {
        i32::MIN / 2
    };
    let max_right_bound = if work_valid {
        work_rect.right.max(base.right)
    } else {
        i32::MAX / 2
    };
    let min_top_bound = if work_valid {
        work_rect.top.min(base.top)
    } else {
        i32::MIN / 2
    };
    let max_bottom_bound = if work_valid {
        work_rect.bottom.max(base.bottom)
    } else {
        i32::MAX / 2
    };

    let max_left_by_vis = if work_valid {
        work_rect.right.saturating_sub(min_vis_x)
    } else {
        i32::MAX / 2
    };
    let min_right_by_vis = if work_valid {
        work_rect.left.saturating_add(min_vis_x)
    } else {
        i32::MIN / 2
    };
    let max_top_by_vis = if work_valid {
        work_rect.bottom.saturating_sub(min_vis_y)
    } else {
        i32::MAX / 2
    };
    let min_bottom_by_vis = if work_valid {
        work_rect.top.saturating_add(min_vis_y)
    } else {
        i32::MIN / 2
    };

    if !lock_aspect {
        let mut left = base.left;
        let mut top = base.top;
        let mut right = base.right;
        let mut bottom = base.bottom;

        if edge.moves_left() {
            let max_left_by_min = right.saturating_sub(min_w);
            let max_left = max_left_by_min.min(max_left_by_vis);
            let lo = min_left_bound.min(max_left);
            left = base.left.saturating_add(dx).clamp(lo, max_left);
        }
        if edge.moves_right() {
            let min_right_by_min = left.saturating_add(min_w);
            let min_right = min_right_by_min.max(min_right_by_vis);
            let hi = max_right_bound.max(min_right);
            right = base.right.saturating_add(dx).clamp(min_right, hi);
        }
        if edge.moves_top() {
            let max_top_by_min = bottom.saturating_sub(min_h);
            let max_top = max_top_by_min.min(max_top_by_vis);
            let lo = min_top_bound.min(max_top);
            top = base.top.saturating_add(dy).clamp(lo, max_top);
        }
        if edge.moves_bottom() {
            let min_bottom_by_min = top.saturating_add(min_h);
            let min_bottom = min_bottom_by_min.max(min_bottom_by_vis);
            let hi = max_bottom_bound.max(min_bottom);
            bottom = base.bottom.saturating_add(dy).clamp(min_bottom, hi);
        }

        return ScreenRect {
            left,
            top,
            right,
            bottom,
        };
    }

    // Aspect-locked proportional resize anchored to the opposite edge/corner
    let orig_w = f64::from(start_w);
    let orig_h = f64::from(start_h);
    let aspect = orig_w / orig_h;

    let (avail_w, avail_h, req_min_w, req_min_h, desired_scale) = match edge {
        ResizeEdge::BottomRight => {
            let aw = max_right_bound.saturating_sub(base.left).max(min_w);
            let ah = max_bottom_bound.saturating_sub(base.top).max(min_h);
            let mw = min_w.max(min_right_by_vis.saturating_sub(base.left));
            let mh = min_h.max(min_bottom_by_vis.saturating_sub(base.top));
            let sx = f64::from(start_w.saturating_add(dx)) / orig_w;
            let sy = f64::from(start_h.saturating_add(dy)) / orig_h;
            let ds = if (sx - 1.0).abs() >= (sy - 1.0).abs() {
                sx
            } else {
                sy
            };
            (aw, ah, mw, mh, ds)
        }
        ResizeEdge::TopLeft => {
            let aw = base.right.saturating_sub(min_left_bound).max(min_w);
            let ah = base.bottom.saturating_sub(min_top_bound).max(min_h);
            let mw = min_w.max(base.right.saturating_sub(max_left_by_vis));
            let mh = min_h.max(base.bottom.saturating_sub(max_top_by_vis));
            let sx = f64::from(start_w.saturating_sub(dx)) / orig_w;
            let sy = f64::from(start_h.saturating_sub(dy)) / orig_h;
            let ds = if (sx - 1.0).abs() >= (sy - 1.0).abs() {
                sx
            } else {
                sy
            };
            (aw, ah, mw, mh, ds)
        }
        ResizeEdge::TopRight => {
            let aw = max_right_bound.saturating_sub(base.left).max(min_w);
            let ah = base.bottom.saturating_sub(min_top_bound).max(min_h);
            let mw = min_w.max(min_right_by_vis.saturating_sub(base.left));
            let mh = min_h.max(base.bottom.saturating_sub(max_top_by_vis));
            let sx = f64::from(start_w.saturating_add(dx)) / orig_w;
            let sy = f64::from(start_h.saturating_sub(dy)) / orig_h;
            let ds = if (sx - 1.0).abs() >= (sy - 1.0).abs() {
                sx
            } else {
                sy
            };
            (aw, ah, mw, mh, ds)
        }
        ResizeEdge::BottomLeft => {
            let aw = base.right.saturating_sub(min_left_bound).max(min_w);
            let ah = max_bottom_bound.saturating_sub(base.top).max(min_h);
            let mw = min_w.max(base.right.saturating_sub(max_left_by_vis));
            let mh = min_h.max(min_bottom_by_vis.saturating_sub(base.top));
            let sx = f64::from(start_w.saturating_sub(dx)) / orig_w;
            let sy = f64::from(start_h.saturating_add(dy)) / orig_h;
            let ds = if (sx - 1.0).abs() >= (sy - 1.0).abs() {
                sx
            } else {
                sy
            };
            (aw, ah, mw, mh, ds)
        }
        ResizeEdge::Left => {
            let aw = base.right.saturating_sub(min_left_bound).max(min_w);
            let ah = max_bottom_bound
                .saturating_sub(min_top_bound)
                .max(min_h);
            let mw = min_w.max(base.right.saturating_sub(max_left_by_vis));
            let mh = min_h;
            let ds = f64::from(start_w.saturating_sub(dx)) / orig_w;
            (aw, ah, mw, mh, ds)
        }
        ResizeEdge::Right => {
            let aw = max_right_bound.saturating_sub(base.left).max(min_w);
            let ah = max_bottom_bound
                .saturating_sub(min_top_bound)
                .max(min_h);
            let mw = min_w.max(min_right_by_vis.saturating_sub(base.left));
            let mh = min_h;
            let ds = f64::from(start_w.saturating_add(dx)) / orig_w;
            (aw, ah, mw, mh, ds)
        }
        ResizeEdge::Top => {
            let aw = max_right_bound
                .saturating_sub(min_left_bound)
                .max(min_w);
            let ah = base.bottom.saturating_sub(min_top_bound).max(min_h);
            let mw = min_w;
            let mh = min_h.max(base.bottom.saturating_sub(max_top_by_vis));
            let ds = f64::from(start_h.saturating_sub(dy)) / orig_h;
            (aw, ah, mw, mh, ds)
        }
        ResizeEdge::Bottom => {
            let aw = max_right_bound
                .saturating_sub(min_left_bound)
                .max(min_w);
            let ah = max_bottom_bound.saturating_sub(base.top).max(min_h);
            let mw = min_w;
            let mh = min_h.max(min_bottom_by_vis.saturating_sub(base.top));
            let ds = f64::from(start_h.saturating_add(dy)) / orig_h;
            (aw, ah, mw, mh, ds)
        }
    };

    let scale_lo = (f64::from(req_min_w) / orig_w).max(f64::from(req_min_h) / orig_h);
    let scale_hi = (f64::from(avail_w) / orig_w)
        .min(f64::from(avail_h) / orig_h)
        .max(scale_lo);
    let clamped_scale = desired_scale.clamp(scale_lo, scale_hi);

    let mut final_w = (orig_w * clamped_scale).round() as i32;
    let mut final_h = (orig_h * clamped_scale).round() as i32;
    if final_w > avail_w && avail_w >= req_min_w {
        final_w = avail_w;
        final_h = (f64::from(final_w) / aspect).floor() as i32;
    }
    if final_h > avail_h && avail_h >= req_min_h {
        final_h = avail_h;
        final_w = (f64::from(final_h) * aspect).floor() as i32;
    }
    final_w = final_w.max(req_min_w);
    final_h = final_h.max(req_min_h);

    match edge {
        ResizeEdge::BottomRight => ScreenRect {
            left: base.left,
            top: base.top,
            right: base.left.saturating_add(final_w),
            bottom: base.top.saturating_add(final_h),
        },
        ResizeEdge::TopLeft => ScreenRect {
            left: base.right.saturating_sub(final_w),
            top: base.bottom.saturating_sub(final_h),
            right: base.right,
            bottom: base.bottom,
        },
        ResizeEdge::TopRight => ScreenRect {
            left: base.left,
            top: base.bottom.saturating_sub(final_h),
            right: base.left.saturating_add(final_w),
            bottom: base.bottom,
        },
        ResizeEdge::BottomLeft => ScreenRect {
            left: base.right.saturating_sub(final_w),
            top: base.top,
            right: base.right,
            bottom: base.top.saturating_add(final_h),
        },
        ResizeEdge::Left => {
            let max_top = max_bottom_bound
                .saturating_sub(final_h)
                .max(min_top_bound);
            let top = base.top.clamp(min_top_bound, max_top);
            ScreenRect {
                left: base.right.saturating_sub(final_w),
                top,
                right: base.right,
                bottom: top.saturating_add(final_h),
            }
        }
        ResizeEdge::Right => {
            let max_top = max_bottom_bound
                .saturating_sub(final_h)
                .max(min_top_bound);
            let top = base.top.clamp(min_top_bound, max_top);
            ScreenRect {
                left: base.left,
                top,
                right: base.left.saturating_add(final_w),
                bottom: top.saturating_add(final_h),
            }
        }
        ResizeEdge::Top => {
            let max_left = max_right_bound
                .saturating_sub(final_w)
                .max(min_left_bound);
            let left = base.left.clamp(min_left_bound, max_left);
            ScreenRect {
                left,
                top: base.bottom.saturating_sub(final_h),
                right: left.saturating_add(final_w),
                bottom: base.bottom,
            }
        }
        ResizeEdge::Bottom => {
            let max_left = max_right_bound
                .saturating_sub(final_w)
                .max(min_left_bound);
            let left = base.left.clamp(min_left_bound, max_left);
            ScreenRect {
                left,
                top: base.top,
                right: left.saturating_add(final_w),
                bottom: base.top.saturating_add(final_h),
            }
        }
    }
}

/// Returns whether dragging `edge` should preserve aspect ratio given `shift_held`.
///
/// Corners lock aspect ratio by default (so resizing a 16:9 stream avoids ugly black letterbox bars)
/// and unlock freeform stretch when `Shift` is held. Single edges stretch freely by default and lock
/// aspect ratio when `Shift` is held.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn should_lock_aspect_for_edge(edge: ResizeEdge, shift_held: bool) -> bool {
    let is_corner = matches!(
        edge,
        ResizeEdge::TopLeft
            | ResizeEdge::TopRight
            | ResizeEdge::BottomLeft
            | ResizeEdge::BottomRight
    );
    if is_corner {
        !shift_held
    } else {
        shift_held
    }
}

/// Computes 4 non-overlapping thin border strip rectangles forming a lightweight hollow preview
/// outline around `rect` (Top, Bottom, Left, Right). Drawing 4 tiny solid strips avoids allocating
/// a full-window layered surface and avoids touching the streaming D3D11 SwapChain mid-drag.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn compute_preview_outline_rects(rect: ScreenRect, thickness: i32) -> [ScreenRect; 4] {
    let w = rect.width().max(2);
    let h = rect.height().max(2);
    let t_x = thickness.clamp(2, (w / 2).max(1));
    let t_y = thickness.clamp(2, (h / 2).max(1));
    let l = rect.left;
    let top = rect.top;
    let r = l.saturating_add(w);
    let b = top.saturating_add(h);

    let top_bar = ScreenRect {
        left: l,
        top,
        right: r,
        bottom: top.saturating_add(t_y),
    };
    let bottom_bar = ScreenRect {
        left: l,
        top: b.saturating_sub(t_y),
        right: r,
        bottom: b,
    };
    let mid_top = top_bar.bottom.min(bottom_bar.top);
    let mid_bottom = top_bar.bottom.max(bottom_bar.top);
    let left_bar = ScreenRect {
        left: l,
        top: mid_top,
        right: l.saturating_add(t_x),
        bottom: mid_bottom,
    };
    let right_bar = ScreenRect {
        left: r.saturating_sub(t_x),
        top: mid_top,
        right: r,
        bottom: mid_bottom,
    };

    [top_bar, bottom_bar, left_bar, right_bar]
}

/// Finalizes a user-dragged resize rectangle before the single commit `SetWindowPos` on mouse-up:
/// 1. Aligns width and height to even physical pixels so hardware YUV/NV12 scalers never receive
///    odd surface dimensions.
/// 2. Ensures a free-resized windowed rect never matches full physical `mon_rect` (within 2px),
///    preventing accidental DXGI borderless-fullscreen flip promotion black flashes (e.g. when the
///    Windows taskbar is auto-hidden).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn finalize_committed_resize_rect(
    rect: ScreenRect,
    edge: ResizeEdge,
    work_rect: ScreenRect,
    mon_rect: ScreenRect,
    min_w: i32,
    min_h: i32,
) -> ScreenRect {
    let eff_min_w = if min_w % 2 == 0 {
        min_w.max(2)
    } else {
        min_w.saturating_add(1).max(2)
    };
    let eff_min_h = if min_h % 2 == 0 {
        min_h.max(2)
    } else {
        min_h.saturating_add(1).max(2)
    };

    let mut l = rect.left;
    let mut t = rect.top;
    let mut r = rect.right;
    let mut b = rect.bottom;

    let mut w = r.saturating_sub(l).max(eff_min_w);
    let mut h = b.saturating_sub(t).max(eff_min_h);

    if w % 2 != 0 {
        if w > eff_min_w {
            w -= 1;
        } else {
            w = w.saturating_add(1);
        }
    }
    if h % 2 != 0 {
        if h > eff_min_h {
            h -= 1;
        } else {
            h = h.saturating_add(1);
        }
    }

    if edge.moves_left() && !edge.moves_right() {
        l = r.saturating_sub(w);
    } else {
        r = l.saturating_add(w);
    }
    if edge.moves_top() && !edge.moves_bottom() {
        t = b.saturating_sub(h);
    } else {
        b = t.saturating_add(h);
    }

    // Prevent accidental DXGI full-monitor independent flip promotion during free windowed resize
    if mon_rect.is_valid() {
        let mon_w = mon_rect.width();
        let mon_h = mon_rect.height();
        let covers_mon = (l - mon_rect.left).abs() <= 2
            && (t - mon_rect.top).abs() <= 2
            && (r - mon_rect.right).abs() <= 2
            && (b - mon_rect.bottom).abs() <= 2
            && w >= mon_w.saturating_sub(2)
            && h >= mon_h.saturating_sub(2);
        if covers_mon && h.saturating_sub(2) >= eff_min_h {
            if edge.moves_top() && !edge.moves_bottom() {
                t = t.saturating_add(2);
            } else {
                b = b.saturating_sub(2);
            }
        }
    }

    // Clamp cleanly if work_rect is valid and single-px rounding nudged across an edge
    if work_rect.is_valid() && r <= l {
        r = l.saturating_add(eff_min_w);
    }
    if work_rect.is_valid() && b <= t {
        b = t.saturating_add(eff_min_h);
    }

    ScreenRect {
        left: l,
        top: t,
        right: r,
        bottom: b,
    }
}

#[cfg(windows)]
pub(super) struct ResizeCallbacks {
    pub on_resize_start: std::sync::Arc<dyn Fn() + Send + Sync>,
    pub on_resize_end: std::sync::Arc<dyn Fn(Option<ScreenRect>) + Send + Sync>,
}

#[cfg(windows)]
mod win32_impl {
    use super::*;
    use std::cell::RefCell;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc, Mutex as StdMutex, OnceLock};
    use std::thread::JoinHandle;

    pub(super) type HWND = isize;
    type HINSTANCE = isize;
    type HMODULE = isize;
    type HICON = isize;
    type HCURSOR = isize;
    type HBRUSH = isize;
    type HDC = isize;
    type HRGN = isize;
    type HMONITOR = isize;
    type HGDIOBJ = isize;
    type ATOM = u16;
    type BOOL = i32;
    type BYTE = u8;
    type COLORREF = u32;
    type WPARAM = usize;
    type LPARAM = isize;
    type LRESULT = isize;

    const GWLP_USERDATA: i32 = -21;
    const HWND_MESSAGE: HWND = -3;
    const HWND_TOPMOST: HWND = -1;

    const WS_POPUP: u32 = 0x8000_0000;
    const WS_EX_TOPMOST: u32 = 0x0000_0008;
    const WS_EX_TRANSPARENT: u32 = 0x0000_0020;
    const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
    const WS_EX_LAYERED: u32 = 0x0008_0000;
    const WS_EX_NOACTIVATE: u32 = 0x0800_0000;

    const LWA_ALPHA: u32 = 0x0000_0002;
    const PREVIEW_ALPHA: BYTE = 220;
    /// CatLink sky-cyan accent border color (`#5AC8FA`, COLORREF byte order `0x00BBGGRR`).
    const PREVIEW_BORDER_COLORREF: COLORREF = 0x00FA_C85A;

    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOMOVE: u32 = 0x0002;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;
    const SWP_SHOWWINDOW: u32 = 0x0040;
    const SWP_HIDEWINDOW: u32 = 0x0080;
    const SWP_ASYNCWINDOWPOS: u32 = 0x4000;

    const WM_PAINT: u32 = 0x000F;
    const WM_QUIT: u32 = 0x0012;
    const WM_ERASEBKGND: u32 = 0x0014;
    const WM_CANCELMODE: u32 = 0x001F;
    const WM_SETCURSOR: u32 = 0x0020;
    const WM_MOUSEACTIVATE: u32 = 0x0021;
    const WM_MOUSEMOVE: u32 = 0x0200;
    const WM_LBUTTONDOWN: u32 = 0x0201;
    const WM_LBUTTONUP: u32 = 0x0202;
    const WM_CAPTURECHANGED: u32 = 0x0215;

    const WM_APP: u32 = 0x8000;
    const WM_APP_SYNC: u32 = WM_APP + 1;
    const WM_APP_SHUTDOWN: u32 = WM_APP + 2;

    const MA_NOACTIVATE: LRESULT = 3;
    const HTCLIENT: u16 = 1;
    const MK_LBUTTON: WPARAM = 0x0001;
    const VK_SHIFT: i32 = 0x10;

    const IDC_SIZENWSE: usize = 32642;
    const IDC_SIZENESW: usize = 32643;
    const IDC_SIZEWE: usize = 32644;
    const IDC_SIZENS: usize = 32645;

    const BLACK_BRUSH: i32 = 4;
    const RGN_DIFF: i32 = 4;
    const ERROR_CLASS_ALREADY_EXISTS: u32 = 1410;
    const MONITOR_DEFAULTTONEAREST: u32 = 2;

    const CONTROL_TAG: isize = 0x100;
    const PREVIEW_TAG: isize = 0x200;

    /// UTF-16 NUL-terminated window class name `CatLinkRemoteResizeHandleWnd`.
    const RESIZE_HANDLE_CLASS_W: [u16; 29] = [
        b'C' as u16,
        b'a' as u16,
        b't' as u16,
        b'L' as u16,
        b'i' as u16,
        b'n' as u16,
        b'k' as u16,
        b'R' as u16,
        b'e' as u16,
        b'm' as u16,
        b'o' as u16,
        b't' as u16,
        b'e' as u16,
        b'R' as u16,
        b'e' as u16,
        b's' as u16,
        b'i' as u16,
        b'z' as u16,
        b'e' as u16,
        b'H' as u16,
        b'a' as u16,
        b'n' as u16,
        b'd' as u16,
        b'l' as u16,
        b'e' as u16,
        b'W' as u16,
        b'n' as u16,
        b'd' as u16,
        0,
    ];

    static CLASS_REGISTERED: OnceLock<bool> = OnceLock::new();

    #[repr(C)]
    #[derive(Debug, Clone, Copy, Default)]
    struct POINT {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    #[derive(Debug, Clone, Copy, Default)]
    struct RECT {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    impl From<RECT> for ScreenRect {
        fn from(r: RECT) -> Self {
            Self {
                left: r.left,
                top: r.top,
                right: r.right,
                bottom: r.bottom,
            }
        }
    }

    #[allow(dead_code)]
    #[repr(C)]
    #[derive(Default)]
    struct MSG {
        hwnd: HWND,
        message: u32,
        w_param: WPARAM,
        l_param: LPARAM,
        time: u32,
        pt: POINT,
    }

    #[allow(dead_code)]
    #[repr(C)]
    struct PAINTSTRUCT {
        hdc: HDC,
        f_erase: BOOL,
        rc_paint: RECT,
        f_restore: BOOL,
        f_inc_update: BOOL,
        rgb_reserved: [u8; 32],
    }

    impl Default for PAINTSTRUCT {
        fn default() -> Self {
            Self {
                hdc: 0,
                f_erase: 0,
                rc_paint: RECT::default(),
                f_restore: 0,
                f_inc_update: 0,
                rgb_reserved: [0u8; 32],
            }
        }
    }

    #[allow(dead_code)]
    #[repr(C)]
    struct WNDCLASSW {
        style: u32,
        lpfn_wnd_proc: Option<unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT>,
        cb_cls_extra: i32,
        cb_wnd_extra: i32,
        h_instance: HINSTANCE,
        h_icon: HICON,
        h_cursor: HCURSOR,
        h_br_background: HBRUSH,
        lpsz_menu_name: *const u16,
        lpsz_class_name: *const u16,
    }

    #[allow(dead_code)]
    #[repr(C)]
    #[derive(Debug, Clone, Copy)]
    struct MONITORINFO {
        cb_size: u32,
        rc_monitor: RECT,
        rc_work: RECT,
        _dw_flags: u32,
    }

    impl Default for MONITORINFO {
        fn default() -> Self {
            Self {
                cb_size: std::mem::size_of::<MONITORINFO>() as u32,
                rc_monitor: RECT::default(),
                rc_work: RECT::default(),
                _dw_flags: 0,
            }
        }
    }

    #[link(name = "user32")]
    unsafe extern "system" {
        fn RegisterClassW(lp_wnd_class: *const WNDCLASSW) -> ATOM;
        fn CreateWindowExW(
            dw_ex_style: u32,
            lp_class_name: *const u16,
            lp_window_name: *const u16,
            dw_style: u32,
            x: i32,
            y: i32,
            n_width: i32,
            n_height: i32,
            h_wnd_parent: HWND,
            h_menu: isize,
            h_instance: HINSTANCE,
            lp_param: *mut c_void,
        ) -> HWND;
        fn DestroyWindow(h_wnd: HWND) -> BOOL;
        fn DefWindowProcW(h_wnd: HWND, msg: u32, w_param: WPARAM, l_param: LPARAM) -> LRESULT;
        fn GetMessageW(
            lp_msg: *mut MSG,
            h_wnd: HWND,
            w_msg_filter_min: u32,
            w_msg_filter_max: u32,
        ) -> BOOL;
        fn TranslateMessage(lp_msg: *const MSG) -> BOOL;
        fn DispatchMessageW(lp_msg: *const MSG) -> LRESULT;
        fn PostQuitMessage(n_exit_code: i32);
        fn PostMessageW(h_wnd: HWND, msg: u32, w_param: WPARAM, l_param: LPARAM) -> BOOL;
        fn PostThreadMessageW(id_thread: u32, msg: u32, w_param: WPARAM, l_param: LPARAM) -> BOOL;
        fn SetLayeredWindowAttributes(
            hwnd: HWND,
            cr_key: COLORREF,
            b_alpha: BYTE,
            dw_flags: u32,
        ) -> BOOL;
        fn SetWindowPos(
            h_wnd: HWND,
            h_wnd_insert_after: HWND,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            u_flags: u32,
        ) -> BOOL;
        fn SetWindowRgn(h_wnd: HWND, h_rgn: HRGN, b_redraw: BOOL) -> i32;
        fn LoadCursorW(h_instance: HINSTANCE, lp_cursor_name: *const u16) -> HCURSOR;
        fn SetCursor(h_cursor: HCURSOR) -> HCURSOR;
        fn SetCapture(h_wnd: HWND) -> HWND;
        fn ReleaseCapture() -> BOOL;
        fn GetCursorPos(lp_point: *mut POINT) -> BOOL;
        fn GetKeyState(n_virt_key: i32) -> i16;
        fn GetWindowRect(h_wnd: HWND, lp_rect: *mut RECT) -> BOOL;
        fn IsWindow(h_wnd: HWND) -> BOOL;
        fn IsWindowVisible(h_wnd: HWND) -> BOOL;
        fn IsIconic(h_wnd: HWND) -> BOOL;
        fn GetForegroundWindow() -> HWND;
        fn SetForegroundWindow(h_wnd: HWND) -> BOOL;
        fn BeginPaint(h_wnd: HWND, lp_paint: *mut PAINTSTRUCT) -> HDC;
        fn EndPaint(h_wnd: HWND, lp_paint: *const PAINTSTRUCT) -> BOOL;
        fn FillRect(h_dc: HDC, lprc: *const RECT, hbr: HBRUSH) -> i32;
        fn MonitorFromWindow(h_wnd: HWND, dw_flags: u32) -> HMONITOR;
        fn GetMonitorInfoW(h_monitor: HMONITOR, lpmi: *mut MONITORINFO) -> BOOL;
    }

    #[cfg(target_pointer_width = "64")]
    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetWindowLongPtrW(h_wnd: HWND, n_index: i32) -> isize;
        fn SetWindowLongPtrW(h_wnd: HWND, n_index: i32, dw_new_long: isize) -> isize;
    }

    #[cfg(target_pointer_width = "32")]
    #[link(name = "user32")]
    unsafe extern "system" {
        #[link_name = "GetWindowLongW"]
        fn GetWindowLongPtrW(h_wnd: HWND, n_index: i32) -> isize;
        #[link_name = "SetWindowLongW"]
        fn SetWindowLongPtrW(h_wnd: HWND, n_index: i32, dw_new_long: isize) -> isize;
    }

    #[link(name = "gdi32")]
    unsafe extern "system" {
        fn GetStockObject(i: i32) -> HGDIOBJ;
        fn CreateSolidBrush(color: COLORREF) -> HBRUSH;
        fn CreateRectRgn(x1: i32, y1: i32, x2: i32, y2: i32) -> HRGN;
        fn CombineRgn(hrgn_dst: HRGN, hrgn_src1: HRGN, hrgn_src2: HRGN, i_mode: i32) -> i32;
        fn DeleteObject(ho: HGDIOBJ) -> BOOL;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetModuleHandleW(lp_module_name: *const u16) -> HMODULE;
        fn GetCurrentThreadId() -> u32;
        fn GetLastError() -> u32;
        fn GetProcAddress(h_module: HMODULE, lp_proc_name: *const u8) -> *const c_void;
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    struct HandleSyncTarget {
        visible: bool,
        moonlight_hwnd: HWND,
        toolbar_hwnd: HWND,
        win_rect: ScreenRect,
        scale_milli: i32,
    }

    impl Default for HandleSyncTarget {
        fn default() -> Self {
            Self {
                visible: false,
                moonlight_hwnd: 0,
                toolbar_hwnd: 0,
                win_rect: ScreenRect {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                },
                scale_milli: 1000,
            }
        }
    }

    struct SharedSyncState {
        desired: HandleSyncTarget,
        applied_visible: bool,
        applied: Option<HandleSyncTarget>,
        sync_posted: bool,
        shutdown_requested: bool,
        handle_hwnds: [HWND; 8],
    }

    #[derive(Clone, Copy)]
    struct ActiveResizeDrag {
        handle_hwnd: HWND,
        edge: ResizeEdge,
        moonlight_hwnd: HWND,
        toolbar_hwnd: HWND,
        start_cursor: (i32, i32),
        start_rect: ScreenRect,
        work_rect: ScreenRect,
        mon_rect: ScreenRect,
        last_applied_rect: ScreenRect,
        has_moved: bool,
    }

    struct CursorSet {
        size_we: HCURSOR,
        size_ns: HCURSOR,
        size_nwse: HCURSOR,
        size_nesw: HCURSOR,
    }

    impl CursorSet {
        fn load() -> Self {
            unsafe {
                Self {
                    size_we: LoadCursorW(0, IDC_SIZEWE as *const u16),
                    size_ns: LoadCursorW(0, IDC_SIZENS as *const u16),
                    size_nwse: LoadCursorW(0, IDC_SIZENWSE as *const u16),
                    size_nesw: LoadCursorW(0, IDC_SIZENESW as *const u16),
                }
            }
        }

        fn for_edge(&self, edge: ResizeEdge) -> HCURSOR {
            match edge {
                ResizeEdge::Left | ResizeEdge::Right => self.size_we,
                ResizeEdge::Top | ResizeEdge::Bottom => self.size_ns,
                ResizeEdge::TopLeft | ResizeEdge::BottomRight => self.size_nwse,
                ResizeEdge::TopRight | ResizeEdge::BottomLeft => self.size_nesw,
            }
        }
    }

    struct ResizeThreadCtx {
        control_hwnd: HWND,
        handles: [HWND; 8],
        preview_bars: [HWND; 4],
        cursors: CursorSet,
        black_brush: HBRUSH,
        preview_brush: HBRUSH,
        shared: Arc<StdMutex<SharedSyncState>>,
        callbacks: Arc<ResizeCallbacks>,
        currently_visible: bool,
        last_applied: Option<HandleSyncTarget>,
        last_top_rgn_key: Option<(i32, i32, Option<ScreenRect>)>,
        active_drag: Option<ActiveResizeDrag>,
    }

    thread_local! {
        static THREAD_CTX: RefCell<Option<ResizeThreadCtx>> = const { RefCell::new(None) };
    }

    fn is_window_valid(hwnd: HWND) -> bool {
        hwnd != 0 && unsafe { IsWindow(hwnd) != 0 }
    }

    fn get_window_rect(hwnd: HWND) -> Option<ScreenRect> {
        let mut r = RECT::default();
        if unsafe { GetWindowRect(hwnd, &mut r) } != 0 {
            let sr = ScreenRect::from(r);
            if sr.is_valid() {
                return Some(sr);
            }
        }
        None
    }

    fn get_cursor_point() -> Option<(i32, i32)> {
        let mut pt = POINT::default();
        if unsafe { GetCursorPos(&mut pt) } != 0 {
            Some((pt.x, pt.y))
        } else {
            None
        }
    }

    fn get_monitor_rects(hwnd: HWND) -> Option<(ScreenRect, ScreenRect)> {
        unsafe {
            let mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            if mon == 0 {
                return None;
            }
            let mut info = MONITORINFO::default();
            if GetMonitorInfoW(mon, &mut info) != 0 {
                let mr = ScreenRect::from(info.rc_monitor);
                let wr = ScreenRect::from(info.rc_work);
                if mr.is_valid() && wr.is_valid() {
                    return Some((mr, wr));
                }
            }
        }
        None
    }

    fn show_preview_outline(preview_bars: [HWND; 4], rect: ScreenRect, scale: f64) {
        let thickness = (3.0 * normalize_scale(scale)).round().clamp(2.0, 6.0) as i32;
        let bars = compute_preview_outline_rects(rect, thickness);
        let flags = SWP_NOACTIVATE | SWP_SHOWWINDOW;
        for (hwnd, bar_rect) in preview_bars.into_iter().zip(bars.into_iter()) {
            if hwnd == 0 {
                continue;
            }
            let w = bar_rect.width().max(1);
            let h = bar_rect.height().max(1);
            unsafe {
                let _ = SetWindowPos(hwnd, HWND_TOPMOST, bar_rect.left, bar_rect.top, w, h, flags);
            }
        }
    }

    fn hide_preview_outline(preview_bars: [HWND; 4]) {
        for hwnd in preview_bars {
            if hwnd != 0 {
                unsafe {
                    let _ = SetWindowPos(
                        hwnd,
                        0,
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_HIDEWINDOW,
                    );
                }
            }
        }
    }

    fn get_window_scale_factor(hwnd: HWND) -> f64 {
        type GetDpiForWindowFn = unsafe extern "system" fn(HWND) -> u32;
        const USER32_W: [u16; 11] = [
            b'u' as u16,
            b's' as u16,
            b'e' as u16,
            b'r' as u16,
            b'3' as u16,
            b'2' as u16,
            b'.' as u16,
            b'd' as u16,
            b'l' as u16,
            b'l' as u16,
            0,
        ];
        unsafe {
            let module = GetModuleHandleW(USER32_W.as_ptr());
            if module == 0 {
                return 1.0;
            }
            let proc_addr = GetProcAddress(module, b"GetDpiForWindow\0".as_ptr());
            if proc_addr.is_null() {
                return 1.0;
            }
            let func: GetDpiForWindowFn = std::mem::transmute(proc_addr);
            let dpi = func(hwnd);
            if dpi >= 48 {
                f64::from(dpi) / 96.0
            } else {
                1.0
            }
        }
    }

    fn ensure_window_class_registered(h_instance: HINSTANCE) -> bool {
        *CLASS_REGISTERED.get_or_init(|| {
            let black_brush = unsafe { GetStockObject(BLACK_BRUSH) };
            let wc = WNDCLASSW {
                style: 0,
                lpfn_wnd_proc: Some(resize_handle_wnd_proc),
                cb_cls_extra: 0,
                cb_wnd_extra: 0,
                h_instance,
                h_icon: 0,
                h_cursor: 0,
                h_br_background: black_brush,
                lpsz_menu_name: std::ptr::null(),
                lpsz_class_name: RESIZE_HANDLE_CLASS_W.as_ptr(),
            };
            let atom = unsafe { RegisterClassW(&wc) };
            if atom != 0 {
                true
            } else {
                unsafe { GetLastError() == ERROR_CLASS_ALREADY_EXISTS }
            }
        })
    }

    fn edge_from_hwnd(hwnd: HWND) -> Option<ResizeEdge> {
        let tag = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) };
        if tag < 0 || tag >= CONTROL_TAG {
            return None;
        }
        ResizeEdge::from_index(tag as usize)
    }

    fn apply_top_handle_region(
        top_hwnd: HWND,
        win_rect: ScreenRect,
        top_rect: ScreenRect,
        scale: f64,
        last_key: &mut Option<(i32, i32, Option<ScreenRect>)>,
    ) {
        if top_hwnd == 0 {
            return;
        }
        let w = top_rect.width().max(1);
        let h = top_rect.height().max(1);
        let exclusion = compute_top_handle_pill_exclusion(win_rect, top_rect, scale);
        let key = (w, h, exclusion);
        if *last_key == Some(key) {
            return;
        }
        *last_key = Some(key);

        unsafe {
            if let Some(ex) = exclusion {
                let full = CreateRectRgn(0, 0, w, h);
                let hole = CreateRectRgn(ex.left, ex.top, ex.right, ex.bottom);
                let dst = CreateRectRgn(0, 0, 0, 0);
                if full != 0 && hole != 0 && dst != 0 {
                    let combined = CombineRgn(dst, full, hole, RGN_DIFF);
                    let _ = DeleteObject(full);
                    let _ = DeleteObject(hole);
                    if combined != 0 {
                        // On success, the OS owns `dst` and it must NOT be deleted.
                        if SetWindowRgn(top_hwnd, dst, 0) == 0 {
                            let _ = DeleteObject(dst);
                        }
                    } else {
                        let _ = DeleteObject(dst);
                    }
                } else {
                    if full != 0 {
                        let _ = DeleteObject(full);
                    }
                    if hole != 0 {
                        let _ = DeleteObject(hole);
                    }
                    if dst != 0 {
                        let _ = DeleteObject(dst);
                    }
                }
            } else {
                let _ = SetWindowRgn(top_hwnd, 0, 0);
            }
        }
    }

    fn hide_all_handles_windows(handles: [HWND; 8]) {
        for hwnd in handles {
            if hwnd != 0 {
                unsafe {
                    let _ = SetWindowPos(
                        hwnd,
                        0,
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_HIDEWINDOW,
                    );
                }
            }
        }
    }

    fn record_applied_hidden(ctx: &mut ResizeThreadCtx, clear_desired_visible: bool) {
        ctx.currently_visible = false;
        ctx.last_applied = None;
        let mut guard = ctx
            .shared
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.applied_visible = false;
        guard.applied = None;
        if clear_desired_visible {
            guard.desired.visible = false;
        }
    }

    fn record_applied_visible(
        ctx: &mut ResizeThreadCtx,
        target: HandleSyncTarget,
        rgn_key: Option<(i32, i32, Option<ScreenRect>)>,
    ) {
        ctx.currently_visible = true;
        ctx.last_applied = Some(target);
        ctx.last_top_rgn_key = rgn_key;
        let mut guard = ctx
            .shared
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.applied_visible = true;
        guard.applied = Some(target);
    }

    fn position_all_handles_windows(
        handles: [HWND; 8],
        win_rect: ScreenRect,
        scale: f64,
        toolbar_hwnd: HWND,
        show: bool,
        last_top_rgn_key: &mut Option<(i32, i32, Option<ScreenRect>)>,
    ) {
        let rects = compute_resize_handle_rects(win_rect, scale);
        let anchor_to_toolbar = toolbar_hwnd != 0
            && is_window_valid(toolbar_hwnd)
            && unsafe { IsWindowVisible(toolbar_hwnd) != 0 };
        let insert_after = if anchor_to_toolbar {
            toolbar_hwnd
        } else {
            HWND_TOPMOST
        };
        let mut flags = SWP_NOACTIVATE;
        if anchor_to_toolbar {
            // Avoid cross-thread synchronous SetWindowPos deadlock when anchoring below main-thread toolbar_hwnd.
            flags |= SWP_ASYNCWINDOWPOS;
        }
        if show {
            flags |= SWP_SHOWWINDOW;
        }

        for (edge, rect) in rects {
            let hwnd = handles[edge.index()];
            if hwnd == 0 {
                continue;
            }
            let w = rect.width().max(1);
            let h = rect.height().max(1);
            unsafe {
                let _ = SetWindowPos(hwnd, insert_after, rect.left, rect.top, w, h, flags);
            }
            if edge == ResizeEdge::Top {
                apply_top_handle_region(hwnd, win_rect, rect, scale, last_top_rgn_key);
            }
        }
    }

    fn apply_sync_from_shared() {
        let (desired, shutdown_requested, has_drag, handles, currently_visible, last_applied) =
            THREAD_CTX.with(|cell| {
                let Ok(mut borrow) = cell.try_borrow_mut() else {
                    return None;
                };
                let ctx = borrow.as_mut()?;
                let (desired, shutdown_requested) = {
                    let mut guard = ctx
                        .shared
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    guard.sync_posted = false;
                    (guard.desired, guard.shutdown_requested)
                };
                if let Some(drag) = ctx.active_drag.as_mut() {
                    drag.toolbar_hwnd = desired.toolbar_hwnd;
                }
                Some((
                    desired,
                    shutdown_requested,
                    ctx.active_drag.is_some(),
                    ctx.handles,
                    ctx.currently_visible,
                    ctx.last_applied,
                ))
            }).unwrap_or((
                HandleSyncTarget::default(),
                false,
                false,
                [0; 8],
                false,
                None,
            ));

        if handles[0] == 0 {
            return;
        }

        if shutdown_requested {
            perform_shutdown_on_thread();
            return;
        }

        if has_drag {
            if !desired.visible && desired.moonlight_hwnd == 0 {
                finish_active_drag(true, false);
            }
            return;
        }

        if !desired.visible || !desired.win_rect.is_valid() || desired.moonlight_hwnd == 0 {
            if currently_visible {
                hide_all_handles_windows(handles);
            }
            THREAD_CTX.with(|cell| {
                if let Ok(mut borrow) = cell.try_borrow_mut() {
                    if let Some(ctx) = borrow.as_mut() {
                        record_applied_hidden(ctx, false);
                    }
                }
            });
            return;
        }

        if currently_visible && last_applied == Some(desired) {
            THREAD_CTX.with(|cell| {
                if let Ok(borrow) = cell.try_borrow() {
                    if let Some(ctx) = borrow.as_ref() {
                        let mut guard = ctx
                            .shared
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        guard.applied_visible = true;
                        guard.applied = Some(desired);
                    }
                }
            });
            return;
        }

        let scale = f64::from(desired.scale_milli.max(250)) / 1000.0;
        let mut rgn_key = THREAD_CTX.with(|cell| {
            cell.try_borrow()
                .ok()
                .and_then(|b| b.as_ref().map(|c| c.last_top_rgn_key))
                .unwrap_or(None)
        });
        position_all_handles_windows(
            handles,
            desired.win_rect,
            scale,
            desired.toolbar_hwnd,
            !currently_visible,
            &mut rgn_key,
        );
        THREAD_CTX.with(|cell| {
            if let Ok(mut borrow) = cell.try_borrow_mut() {
                if let Some(ctx) = borrow.as_mut() {
                    record_applied_visible(ctx, desired, rgn_key);
                }
            }
        });
    }

    fn begin_drag_on_handle(hwnd: HWND, edge: ResizeEdge) {
        let prep = THREAD_CTX.with(|cell| {
            let Ok(borrow) = cell.try_borrow() else {
                return None;
            };
            let ctx = borrow.as_ref()?;
            let guard = ctx
                .shared
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            Some((
                guard.desired.moonlight_hwnd,
                guard.desired.toolbar_hwnd,
                Arc::clone(&ctx.callbacks),
                ctx.handles,
                ctx.preview_bars,
            ))
        });

        let Some((moonlight_hwnd, toolbar_hwnd, callbacks, handles, preview_bars)) = prep else {
            return;
        };

        if !is_window_valid(moonlight_hwnd)
            || unsafe { IsWindowVisible(moonlight_hwnd) == 0 || IsIconic(moonlight_hwnd) != 0 }
        {
            hide_preview_outline(preview_bars);
            hide_all_handles_windows(handles);
            THREAD_CTX.with(|cell| {
                if let Ok(mut borrow) = cell.try_borrow_mut() {
                    if let Some(ctx) = borrow.as_mut() {
                        record_applied_hidden(ctx, true);
                    }
                }
            });
            return;
        }

        let Some(start_cursor) = get_cursor_point() else {
            return;
        };
        let Some(start_rect) = get_window_rect(moonlight_hwnd) else {
            return;
        };
        let (mon_rect, work_rect) =
            get_monitor_rects(moonlight_hwnd).unwrap_or((start_rect, start_rect));
        let scale = get_window_scale_factor(moonlight_hwnd);

        let installed = THREAD_CTX.with(|cell| {
            let Ok(mut borrow) = cell.try_borrow_mut() else {
                return false;
            };
            let Some(ctx) = borrow.as_mut() else {
                return false;
            };
            ctx.active_drag = Some(ActiveResizeDrag {
                handle_hwnd: hwnd,
                edge,
                moonlight_hwnd,
                toolbar_hwnd,
                start_cursor,
                start_rect,
                work_rect,
                mon_rect,
                last_applied_rect: start_rect,
                has_moved: false,
            });
            true
        });

        if !installed {
            return;
        }

        show_preview_outline(preview_bars, start_rect, scale);
        unsafe {
            let _ = SetCapture(hwnd);
        }
        (callbacks.on_resize_start)();
    }

    fn handle_mouse_move(hwnd: HWND, w_param: WPARAM) {
        let snapshot = THREAD_CTX.with(|cell| {
            let Ok(borrow) = cell.try_borrow() else {
                return None;
            };
            let ctx = borrow.as_ref()?;
            let drag = ctx.active_drag?;
            if drag.handle_hwnd != hwnd {
                return None;
            }
            Some((drag, ctx.preview_bars))
        });

        let Some((drag, preview_bars)) = snapshot else {
            return;
        };

        if (w_param & MK_LBUTTON) == 0 {
            finish_active_drag(true, true);
            return;
        }

        if !is_window_valid(drag.moonlight_hwnd) {
            finish_active_drag(true, false);
            return;
        }

        let Some((cur_x, cur_y)) = get_cursor_point() else {
            return;
        };
        let dx = cur_x.saturating_sub(drag.start_cursor.0);
        let dy = cur_y.saturating_sub(drag.start_cursor.1);
        let shift_held = unsafe { GetKeyState(VK_SHIFT) < 0 };
        let lock_aspect = should_lock_aspect_for_edge(drag.edge, shift_held);
        let scale = get_window_scale_factor(drag.moonlight_hwnd);
        let (min_w, min_h) = compute_scaled_min_size(scale, drag.work_rect);

        let raw_next = compute_resized_window_rect_with_min(
            drag.start_rect,
            drag.edge,
            dx,
            dy,
            drag.work_rect,
            lock_aspect,
            min_w,
            min_h,
        );
        let next_rect = finalize_committed_resize_rect(
            raw_next,
            drag.edge,
            drag.work_rect,
            drag.mon_rect,
            min_w,
            min_h,
        );
        if next_rect == drag.last_applied_rect {
            return;
        }

        THREAD_CTX.with(|cell| {
            if let Ok(mut borrow) = cell.try_borrow_mut() {
                if let Some(ctx) = borrow.as_mut() {
                    if let Some(active) = ctx.active_drag.as_mut() {
                        active.last_applied_rect = next_rect;
                        active.has_moved = true;
                    }
                }
            }
        });

        // Rubber-band preview ONLY during drag: NEVER hammer Moonlight's live 120Hz D3D11
        // SwapChain or Win10 SetWindowRgn mid-drag (which triggers GPU driver TDR 0x141 resets
        // and subsequent D3D11 Access Violation crashes on hybrid AMD/NVIDIA laptops).
        show_preview_outline(preview_bars, next_rect, scale);
    }

    fn finish_active_drag(release_capture: bool, restore_focus: bool) {
        let taken = THREAD_CTX.with(|cell| {
            let Ok(mut borrow) = cell.try_borrow_mut() else {
                return None;
            };
            let ctx = borrow.as_mut()?;
            let drag = ctx.active_drag.take()?;
            Some((
                drag,
                ctx.handles,
                ctx.preview_bars,
                Arc::clone(&ctx.callbacks),
                ctx.last_top_rgn_key,
            ))
        });

        let Some((drag, handles, preview_bars, callbacks, mut rgn_key)) = taken else {
            return;
        };

        hide_preview_outline(preview_bars);

        if release_capture {
            unsafe {
                let _ = ReleaseCapture();
            }
        }

        if is_window_valid(drag.moonlight_hwnd)
            && unsafe { IsWindowVisible(drag.moonlight_hwnd) != 0 && IsIconic(drag.moonlight_hwnd) == 0 }
        {
            let scale = get_window_scale_factor(drag.moonlight_hwnd);
            let scale_milli = (normalize_scale(scale) * 1000.0).round() as i32;
            let (min_w, min_h) = compute_scaled_min_size(scale, drag.work_rect);
            let changed = drag.has_moved && drag.last_applied_rect != drag.start_rect;
            let final_rect = if changed {
                finalize_committed_resize_rect(
                    drag.last_applied_rect,
                    drag.edge,
                    drag.work_rect,
                    drag.mon_rect,
                    min_w,
                    min_h,
                )
            } else {
                drag.start_rect
            };

            if changed {
                // Single authoritative SetWindowPos commit on mouse-up -> 0 mid-drag SwapChain churn.
                unsafe {
                    let _ = SetWindowPos(
                        drag.moonlight_hwnd,
                        0,
                        final_rect.left,
                        final_rect.top,
                        final_rect.width().max(2),
                        final_rect.height().max(2),
                        SWP_NOACTIVATE | SWP_NOZORDER | SWP_ASYNCWINDOWPOS,
                    );
                }
            }

            // Update `shared.desired` with the finalized bounds only while visibility for this
            // window is still desired; preserve any pending `hide()` or shutdown request.
            let (keep_visible, latest_toolbar_hwnd, shutdown_requested) = THREAD_CTX.with(|cell| {
                let Ok(borrow) = cell.try_borrow() else {
                    return (false, drag.toolbar_hwnd, false);
                };
                let Some(ctx) = borrow.as_ref() else {
                    return (false, drag.toolbar_hwnd, false);
                };
                let mut guard = ctx
                    .shared
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if guard.shutdown_requested {
                    return (false, guard.desired.toolbar_hwnd, true);
                }
                if guard.desired.visible && guard.desired.moonlight_hwnd == drag.moonlight_hwnd {
                    guard.desired.win_rect = final_rect;
                    guard.desired.scale_milli = scale_milli;
                    (true, guard.desired.toolbar_hwnd, false)
                } else {
                    (false, guard.desired.toolbar_hwnd, false)
                }
            });

            if keep_visible && changed {
                position_all_handles_windows(
                    handles,
                    final_rect,
                    scale,
                    latest_toolbar_hwnd,
                    false,
                    &mut rgn_key,
                );
                let applied_target = HandleSyncTarget {
                    visible: true,
                    moonlight_hwnd: drag.moonlight_hwnd,
                    toolbar_hwnd: latest_toolbar_hwnd,
                    win_rect: final_rect,
                    scale_milli,
                };
                THREAD_CTX.with(|cell| {
                    if let Ok(mut borrow) = cell.try_borrow_mut() {
                        if let Some(ctx) = borrow.as_mut() {
                            record_applied_visible(ctx, applied_target, rgn_key);
                        }
                    }
                });
            }

            (callbacks.on_resize_end)(if changed { Some(final_rect) } else { None });

            if !shutdown_requested && keep_visible {
                if restore_focus {
                    unsafe {
                        let _ = SetForegroundWindow(drag.moonlight_hwnd);
                    }
                } else {
                    unsafe {
                        let fg = GetForegroundWindow();
                        if fg == 0 || fg == latest_toolbar_hwnd || handles.contains(&fg) {
                            let _ = SetForegroundWindow(drag.moonlight_hwnd);
                        }
                    }
                }
            }
        } else {
            hide_all_handles_windows(handles);
            THREAD_CTX.with(|cell| {
                if let Ok(mut borrow) = cell.try_borrow_mut() {
                    if let Some(ctx) = borrow.as_mut() {
                        record_applied_hidden(ctx, true);
                    }
                }
            });
            (callbacks.on_resize_end)(None);
        }

        // Immediately consume any `hide()`, target update, or shutdown queued during the drag.
        apply_sync_from_shared();
    }

    fn perform_shutdown_on_thread() {
        let shutdown_state = THREAD_CTX.with(|cell| {
            let Ok(mut borrow) = cell.try_borrow_mut() else {
                return None;
            };
            let ctx = borrow.as_mut()?;
            let had_active_drag = ctx.active_drag.take().is_some();
            let handles = ctx.handles;
            let preview_bars = ctx.preview_bars;
            let preview_brush = ctx.preview_brush;
            let control = ctx.control_hwnd;
            ctx.handles = [0; 8];
            ctx.preview_bars = [0; 4];
            ctx.preview_brush = 0;
            ctx.control_hwnd = 0;
            ctx.currently_visible = false;
            ctx.last_applied = None;
            ctx.last_top_rgn_key = None;
            if let Ok(mut guard) = ctx.shared.lock() {
                guard.handle_hwnds = [0; 8];
                guard.desired.visible = false;
                guard.desired.moonlight_hwnd = 0;
                guard.applied_visible = false;
                guard.applied = None;
                guard.sync_posted = false;
            }
            Some((had_active_drag, handles, preview_bars, preview_brush, control))
        });

        if let Some((had_active_drag, handles, preview_bars, preview_brush, control)) =
            shutdown_state
        {
            if had_active_drag {
                unsafe {
                    let _ = ReleaseCapture();
                }
            }
            for hwnd in preview_bars {
                if hwnd != 0 && is_window_valid(hwnd) {
                    unsafe {
                        let _ = DestroyWindow(hwnd);
                    }
                }
            }
            for hwnd in handles {
                if hwnd != 0 && is_window_valid(hwnd) {
                    unsafe {
                        let _ = DestroyWindow(hwnd);
                    }
                }
            }
            if control != 0 && is_window_valid(control) {
                unsafe {
                    let _ = DestroyWindow(control);
                }
            }
            if preview_brush != 0 {
                unsafe {
                    let _ = DeleteObject(preview_brush);
                }
            }
        }

        unsafe {
            PostQuitMessage(0);
        }
    }

    unsafe extern "system" fn resize_handle_wnd_proc(
        hwnd: HWND,
        msg: u32,
        w_param: WPARAM,
        l_param: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_APP_SYNC => {
                apply_sync_from_shared();
                0
            }
            WM_APP_SHUTDOWN => {
                perform_shutdown_on_thread();
                0
            }
            WM_MOUSEACTIVATE => MA_NOACTIVATE,
            WM_SETCURSOR => {
                let hit_test = (l_param as usize & 0xFFFF) as u16;
                if hit_test == HTCLIENT {
                    if let Some(edge) = edge_from_hwnd(hwnd) {
                        let cursor = THREAD_CTX.with(|cell| {
                            cell.try_borrow()
                                .ok()
                                .and_then(|b| b.as_ref().map(|c| c.cursors.for_edge(edge)))
                                .unwrap_or(0)
                        });
                        if cursor != 0 {
                            unsafe {
                                let _ = SetCursor(cursor);
                            }
                            return 1;
                        }
                    }
                }
                unsafe { DefWindowProcW(hwnd, msg, w_param, l_param) }
            }
            WM_ERASEBKGND => 1,
            WM_PAINT => {
                let tag = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) };
                let brush = THREAD_CTX.with(|cell| {
                    cell.try_borrow()
                        .ok()
                        .and_then(|b| {
                            b.as_ref().map(|c| {
                                if tag == PREVIEW_TAG && c.preview_brush != 0 {
                                    c.preview_brush
                                } else {
                                    c.black_brush
                                }
                            })
                        })
                        .unwrap_or(0)
                });
                unsafe {
                    let mut ps = PAINTSTRUCT::default();
                    let hdc = BeginPaint(hwnd, &mut ps);
                    if hdc != 0 && brush != 0 {
                        let _ = FillRect(hdc, &ps.rc_paint, brush);
                    }
                    let _ = EndPaint(hwnd, &ps);
                }
                0
            }
            WM_LBUTTONDOWN => {
                if let Some(edge) = edge_from_hwnd(hwnd) {
                    begin_drag_on_handle(hwnd, edge);
                }
                0
            }
            WM_MOUSEMOVE => {
                handle_mouse_move(hwnd, w_param);
                0
            }
            WM_LBUTTONUP => {
                finish_active_drag(true, true);
                0
            }
            WM_CAPTURECHANGED | WM_CANCELMODE => {
                finish_active_drag(false, false);
                0
            }
            _ => unsafe { DefWindowProcW(hwnd, msg, w_param, l_param) },
        }
    }

    pub(super) struct ControllerInner {
        control_hwnd: HWND,
        thread_id: u32,
        shared: Arc<StdMutex<SharedSyncState>>,
        shutdown_sent: AtomicBool,
        join_handle: StdMutex<Option<JoinHandle<()>>>,
    }

    impl ControllerInner {
        pub(super) fn spawn(callbacks: ResizeCallbacks) -> Option<Arc<Self>> {
            let shared = Arc::new(StdMutex::new(SharedSyncState {
                desired: HandleSyncTarget::default(),
                applied_visible: false,
                applied: None,
                sync_posted: false,
                shutdown_requested: false,
                handle_hwnds: [0; 8],
            }));
            let shared_thread = Arc::clone(&shared);
            let callbacks = Arc::new(callbacks);
            let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(HWND, u32), ()>>(1);

            let jh = std::thread::Builder::new()
                .name("catlink-resize-handles".into())
                .spawn(move || {
                    let h_instance = unsafe { GetModuleHandleW(std::ptr::null()) };
                    if !ensure_window_class_registered(h_instance) {
                        let _ = ready_tx.send(Err(()));
                        return;
                    }

                    let control_hwnd = unsafe {
                        CreateWindowExW(
                            0,
                            RESIZE_HANDLE_CLASS_W.as_ptr(),
                            std::ptr::null(),
                            0,
                            0,
                            0,
                            0,
                            0,
                            HWND_MESSAGE,
                            0,
                            h_instance,
                            std::ptr::null_mut(),
                        )
                    };
                    if control_hwnd == 0 {
                        let _ = ready_tx.send(Err(()));
                        return;
                    }
                    unsafe {
                        let _ = SetWindowLongPtrW(control_hwnd, GWLP_USERDATA, CONTROL_TAG);
                    }

                    let ex_style =
                        WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TOPMOST;
                    let mut handles = [0 as HWND; 8];
                    let mut creation_ok = true;
                    for edge in ResizeEdge::ALL {
                        let hwnd = unsafe {
                            CreateWindowExW(
                                ex_style,
                                RESIZE_HANDLE_CLASS_W.as_ptr(),
                                std::ptr::null(),
                                WS_POPUP,
                                0,
                                0,
                                1,
                                1,
                                0,
                                0,
                                h_instance,
                                std::ptr::null_mut(),
                            )
                        };
                        if hwnd == 0 {
                            creation_ok = false;
                            break;
                        }
                        unsafe {
                            let _ = SetWindowLongPtrW(hwnd, GWLP_USERDATA, edge.index() as isize);
                            let _ = SetLayeredWindowAttributes(hwnd, 0, 1, LWA_ALPHA);
                        }
                        handles[edge.index()] = hwnd;
                    }

                    let preview_ex_style = WS_EX_LAYERED
                        | WS_EX_TRANSPARENT
                        | WS_EX_TOOLWINDOW
                        | WS_EX_NOACTIVATE
                        | WS_EX_TOPMOST;
                    let mut preview_bars = [0 as HWND; 4];
                    if creation_ok {
                        for bar in &mut preview_bars {
                            let hwnd = unsafe {
                                CreateWindowExW(
                                    preview_ex_style,
                                    RESIZE_HANDLE_CLASS_W.as_ptr(),
                                    std::ptr::null(),
                                    WS_POPUP,
                                    0,
                                    0,
                                    1,
                                    1,
                                    0,
                                    0,
                                    h_instance,
                                    std::ptr::null_mut(),
                                )
                            };
                            if hwnd == 0 {
                                creation_ok = false;
                                break;
                            }
                            unsafe {
                                let _ = SetWindowLongPtrW(hwnd, GWLP_USERDATA, PREVIEW_TAG);
                                let _ =
                                    SetLayeredWindowAttributes(hwnd, 0, PREVIEW_ALPHA, LWA_ALPHA);
                            }
                            *bar = hwnd;
                        }
                    }

                    if !creation_ok {
                        for h in preview_bars {
                            if h != 0 {
                                unsafe {
                                    let _ = DestroyWindow(h);
                                }
                            }
                        }
                        for h in handles {
                            if h != 0 {
                                unsafe {
                                    let _ = DestroyWindow(h);
                                }
                            }
                        }
                        unsafe {
                            let _ = DestroyWindow(control_hwnd);
                        }
                        let _ = ready_tx.send(Err(()));
                        return;
                    }

                    {
                        let mut guard = shared_thread
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        guard.handle_hwnds = handles;
                    }

                    let black_brush = unsafe { GetStockObject(BLACK_BRUSH) };
                    let preview_brush = unsafe { CreateSolidBrush(PREVIEW_BORDER_COLORREF) };
                    let cursors = CursorSet::load();
                    THREAD_CTX.with(|cell| {
                        *cell.borrow_mut() = Some(ResizeThreadCtx {
                            control_hwnd,
                            handles,
                            preview_bars,
                            cursors,
                            black_brush,
                            preview_brush,
                            shared: Arc::clone(&shared_thread),
                            callbacks,
                            currently_visible: false,
                            last_applied: None,
                            last_top_rgn_key: None,
                            active_drag: None,
                        });
                    });

                    let thread_id = unsafe { GetCurrentThreadId() };
                    let _ = ready_tx.send(Ok((control_hwnd, thread_id)));

                    let mut msg = MSG::default();
                    while unsafe { GetMessageW(&mut msg, 0, 0, 0) } > 0 {
                        unsafe {
                            let _ = TranslateMessage(&msg);
                            let _ = DispatchMessageW(&msg);
                        }
                    }

                    // Deterministic fallback cleanup in case loop exited via WM_QUIT directly
                    let leftover = THREAD_CTX.with(|cell| {
                        cell.try_borrow_mut()
                            .ok()
                            .and_then(|mut b| b.take())
                    });
                    if let Some(ctx) = leftover {
                        if ctx.active_drag.is_some() {
                            unsafe {
                                let _ = ReleaseCapture();
                            }
                        }
                        for h in ctx.preview_bars {
                            if h != 0 && is_window_valid(h) {
                                unsafe {
                                    let _ = DestroyWindow(h);
                                }
                            }
                        }
                        for h in ctx.handles {
                            if h != 0 && is_window_valid(h) {
                                unsafe {
                                    let _ = DestroyWindow(h);
                                }
                            }
                        }
                        if ctx.control_hwnd != 0 && is_window_valid(ctx.control_hwnd) {
                            unsafe {
                                let _ = DestroyWindow(ctx.control_hwnd);
                            }
                        }
                        if ctx.preview_brush != 0 {
                            unsafe {
                                let _ = DeleteObject(ctx.preview_brush);
                            }
                        }
                        if let Ok(mut guard) = ctx.shared.lock() {
                            guard.handle_hwnds = [0; 8];
                            guard.applied_visible = false;
                            guard.applied = None;
                            guard.sync_posted = false;
                        }
                    }
                })
                .ok()?;

            match ready_rx.recv() {
                Ok(Ok((control_hwnd, thread_id))) => Some(Arc::new(Self {
                    control_hwnd,
                    thread_id,
                    shared,
                    shutdown_sent: AtomicBool::new(false),
                    join_handle: StdMutex::new(Some(jh)),
                })),
                _ => {
                    let _ = jh.join();
                    None
                }
            }
        }

        pub(super) fn sync_visible(
            &self,
            moonlight_hwnd: HWND,
            toolbar_hwnd: HWND,
            win_rect: ScreenRect,
            scale: f64,
        ) {
            if self.shutdown_sent.load(Ordering::Acquire) {
                return;
            }
            let target = HandleSyncTarget {
                visible: true,
                moonlight_hwnd,
                toolbar_hwnd,
                win_rect,
                scale_milli: (normalize_scale(scale) * 1000.0).round() as i32,
            };
            let should_post = {
                let mut guard = self
                    .shared
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                let already_synced = guard.desired == target
                    && guard.applied_visible
                    && guard.applied == Some(target);
                if guard.shutdown_requested || already_synced {
                    false
                } else {
                    guard.desired = target;
                    if !guard.sync_posted {
                        guard.sync_posted = true;
                        true
                    } else {
                        false
                    }
                }
            };
            if should_post {
                let posted = unsafe { PostMessageW(self.control_hwnd, WM_APP_SYNC, 0, 0) != 0 };
                if !posted {
                    let mut guard = self
                        .shared
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    guard.sync_posted = false;
                }
            }
        }

        pub(super) fn hide(&self) {
            if self.shutdown_sent.load(Ordering::Acquire) {
                return;
            }
            let should_post = {
                let mut guard = self
                    .shared
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if guard.shutdown_requested || (!guard.desired.visible && !guard.applied_visible) {
                    false
                } else {
                    guard.desired.visible = false;
                    if !guard.sync_posted {
                        guard.sync_posted = true;
                        true
                    } else {
                        false
                    }
                }
            };
            if should_post {
                let posted = unsafe { PostMessageW(self.control_hwnd, WM_APP_SYNC, 0, 0) != 0 };
                if !posted {
                    let mut guard = self
                        .shared
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    guard.sync_posted = false;
                }
            }
        }

        pub(super) fn owns_hwnd(&self, hwnd: HWND) -> bool {
            if hwnd == 0 {
                return false;
            }
            let guard = self
                .shared
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.handle_hwnds.contains(&hwnd)
        }

        pub(super) fn shutdown(&self) {
            if self.shutdown_sent.swap(true, Ordering::AcqRel) {
                return;
            }
            {
                let mut guard = self
                    .shared
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                guard.shutdown_requested = true;
                guard.desired.visible = false;
                guard.desired.moonlight_hwnd = 0;
            }
            let posted = unsafe { PostMessageW(self.control_hwnd, WM_APP_SHUTDOWN, 0, 0) != 0 };
            if !posted && self.thread_id != 0 {
                unsafe {
                    let _ = PostThreadMessageW(self.thread_id, WM_QUIT, 0, 0);
                }
            }

            let handle = self
                .join_handle
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take();
            if let Some(jh) = handle {
                if jh.thread().id() != std::thread::current().id() {
                    let _ = jh.join();
                }
            }
        }
    }

    impl Drop for ControllerInner {
        fn drop(&mut self) {
            self.shutdown();
        }
    }
}

/// Thread-safe handle managing the dedicated Win32 message thread and 8 transparent resize
/// handle windows surrounding the active borderless Moonlight window.
#[cfg(windows)]
#[derive(Clone)]
pub(super) struct ResizeHandlesController {
    inner: std::sync::Arc<win32_impl::ControllerInner>,
}

#[cfg(windows)]
impl ResizeHandlesController {
    pub(super) fn spawn(callbacks: ResizeCallbacks) -> Option<Self> {
        win32_impl::ControllerInner::spawn(callbacks).map(|inner| Self { inner })
    }

    pub(super) fn sync_visible(
        &self,
        moonlight_hwnd: win32_impl::HWND,
        toolbar_hwnd: win32_impl::HWND,
        win_rect: ScreenRect,
        scale: f64,
    ) {
        self.inner
            .sync_visible(moonlight_hwnd, toolbar_hwnd, win_rect, scale);
    }

    pub(super) fn hide(&self) {
        self.inner.hide();
    }

    pub(super) fn owns_hwnd(&self, hwnd: win32_impl::HWND) -> bool {
        self.inner.owns_hwnd(hwnd)
    }

    pub(super) fn shutdown(&self) {
        self.inner.shutdown();
    }
}

/// Zero-overhead non-Windows stub so Linux/macOS builds compile cleanly with zero warnings.
#[cfg(not(windows))]
#[allow(dead_code)]
#[derive(Clone, Default)]
pub(super) struct ResizeHandlesController;

#[cfg(not(windows))]
impl ResizeHandlesController {
    #[allow(dead_code)]
    pub(super) fn hide(&self) {}

    #[allow(dead_code)]
    pub(super) fn shutdown(&self) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect_by_edge(rects: &[(ResizeEdge, ScreenRect); 8], edge: ResizeEdge) -> ScreenRect {
        rects
            .iter()
            .find(|(e, _)| *e == edge)
            .map(|(_, r)| *r)
            .expect("edge must exist")
    }

    fn rects_overlap(a: ScreenRect, b: ScreenRect) -> bool {
        a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
    }

    #[test]
    fn resize_handle_rects_cover_all_8_edges_at_100_150_and_200_dpi() {
        let win = ScreenRect {
            left: 200,
            top: 100,
            right: 1800,
            bottom: 1000,
        };

        // 100% DPI: edge_px = 7 (3 out + 4 in), corner_px = 14 (2 out + 12 in)
        let r100 = compute_resize_handle_rects(win, 1.0);
        let tl = rect_by_edge(&r100, ResizeEdge::TopLeft);
        let tr = rect_by_edge(&r100, ResizeEdge::TopRight);
        let bl = rect_by_edge(&r100, ResizeEdge::BottomLeft);
        let br = rect_by_edge(&r100, ResizeEdge::BottomRight);
        let left = rect_by_edge(&r100, ResizeEdge::Left);
        let right = rect_by_edge(&r100, ResizeEdge::Right);
        let top = rect_by_edge(&r100, ResizeEdge::Top);
        let bottom = rect_by_edge(&r100, ResizeEdge::Bottom);

        assert_eq!((tl.width(), tl.height()), (14, 14));
        assert_eq!((tr.width(), tr.height()), (14, 14));
        assert_eq!((bl.width(), bl.height()), (14, 14));
        assert_eq!((br.width(), br.height()), (14, 14));
        assert_eq!((tl.left, tl.top), (198, 98));
        assert_eq!((br.right, br.bottom), (1802, 1002));

        assert_eq!(left.width(), 7);
        assert_eq!(left.left, win.left - 3);
        assert_eq!(left.right, win.left + 4);
        assert_eq!((left.top, left.bottom), (tl.bottom, bl.top));

        assert_eq!(right.width(), 7);
        assert_eq!(right.left, win.right - 4);
        assert_eq!(right.right, win.right + 3);
        assert_eq!((right.top, right.bottom), (tr.bottom, br.top));

        assert_eq!(top.height(), 7);
        assert_eq!(top.top, win.top - 3);
        assert_eq!(top.bottom, win.top + 4);
        assert_eq!((top.left, top.right), (tl.right, tr.left));
        // Must stay strictly above expanded toolbar capsule (top + 6px at 100% DPI)
        assert!(top.bottom < win.top + 6);

        assert_eq!(bottom.height(), 7);
        assert_eq!(bottom.top, win.bottom - 4);
        assert_eq!(bottom.bottom, win.bottom + 3);
        assert_eq!((bottom.left, bottom.right), (bl.right, br.left));

        // Zero pairwise overlap among all 8 handle rectangles
        for i in 0..8 {
            assert!(r100[i].1.is_valid());
            for j in (i + 1)..8 {
                assert!(
                    !rects_overlap(r100[i].1, r100[j].1),
                    "handles {:?} and {:?} must not overlap",
                    r100[i].0,
                    r100[j].0
                );
            }
        }

        // 150% DPI: edge_px = 11, corner_px = 21
        let r150 = compute_resize_handle_rects(win, 1.5);
        assert_eq!(rect_by_edge(&r150, ResizeEdge::TopLeft).width(), 21);
        assert_eq!(rect_by_edge(&r150, ResizeEdge::Left).width(), 11);
        assert_eq!(rect_by_edge(&r150, ResizeEdge::Top).height(), 11);
        // Must still stay above expanded toolbar capsule (top + 9px at 150% DPI)
        assert!(rect_by_edge(&r150, ResizeEdge::Top).bottom < win.top + 9);

        // 200% DPI: edge_px = 14 (clamped), corner_px = 26 (clamped)
        let r200 = compute_resize_handle_rects(win, 2.0);
        assert_eq!(rect_by_edge(&r200, ResizeEdge::BottomRight).width(), 26);
        assert_eq!(rect_by_edge(&r200, ResizeEdge::Right).width(), 14);
        assert!(rect_by_edge(&r200, ResizeEdge::Top).bottom < win.top + 12);

        // Extreme invalid scales safely fall back/clamp
        let r_nan = compute_resize_handle_rects(win, f64::NAN);
        assert_eq!(rect_by_edge(&r_nan, ResizeEdge::Left).width(), 7);
        let r_huge = compute_resize_handle_rects(win, 10.0);
        assert_eq!(rect_by_edge(&r_huge, ResizeEdge::Left).width(), 14);
        assert_eq!(rect_by_edge(&r_huge, ResizeEdge::TopLeft).width(), 26);
    }

    #[test]
    fn top_handle_pill_exclusion_clears_collapsed_capsule_zone() {
        let win = ScreenRect {
            left: 200,
            top: 100,
            right: 1800,
            bottom: 1000,
        };
        let rects = compute_resize_handle_rects(win, 1.0);
        let top = rect_by_edge(&rects, ResizeEdge::Top);
        let ex = compute_top_handle_pill_exclusion(win, top, 1.0)
            .expect("normal window must carve centered pill exclusion");

        // Exterior 3px strip stays intact; only the interior 4px below window top is excluded
        assert_eq!(ex.top, 3);
        assert_eq!(ex.bottom, 7);
        assert_eq!(ex.width(), 144 + 8);
        let ex_screen_center = top.left + (ex.left + ex.right) / 2;
        let win_center = win.left + win.width() / 2;
        assert!((ex_screen_center - win_center).abs() <= 1);
    }

    #[test]
    fn resized_rect_enforces_min_size_and_anchors_opposite_edges() {
        let work = ScreenRect {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1392,
        };
        let start = ScreenRect {
            left: 300,
            top: 200,
            right: 1580,
            bottom: 920,
        };

        // Drag Left edge way past minimum width: right edge stays anchored at 1580
        let from_left = compute_resized_window_rect(start, ResizeEdge::Left, 2000, 0, work, false);
        assert_eq!(from_left.right, start.right);
        assert_eq!(from_left.width(), RESIZE_MIN_WIDTH);
        assert_eq!(from_left.left, start.right - RESIZE_MIN_WIDTH);
        assert_eq!((from_left.top, from_left.bottom), (start.top, start.bottom));

        // Drag Top edge way past minimum height: bottom edge stays anchored at 920
        let from_top = compute_resized_window_rect(start, ResizeEdge::Top, 0, 2000, work, false);
        assert_eq!(from_top.bottom, start.bottom);
        assert_eq!(from_top.height(), RESIZE_MIN_HEIGHT);
        assert_eq!(from_top.top, start.bottom - RESIZE_MIN_HEIGHT);
        assert_eq!((from_top.left, from_top.right), (start.left, start.right));

        // Drag TopLeft corner way inward: bottom-right corner stays strictly anchored
        let from_tl = compute_resized_window_rect(start, ResizeEdge::TopLeft, 2000, 2000, work, false);
        assert_eq!((from_tl.right, from_tl.bottom), (start.right, start.bottom));
        assert_eq!((from_tl.width(), from_tl.height()), (RESIZE_MIN_WIDTH, RESIZE_MIN_HEIGHT));

        // Drag BottomRight corner way inward: top-left corner stays strictly anchored
        let from_br =
            compute_resized_window_rect(start, ResizeEdge::BottomRight, -2000, -2000, work, false);
        assert_eq!((from_br.left, from_br.top), (start.left, start.top));
        assert_eq!((from_br.width(), from_br.height()), (RESIZE_MIN_WIDTH, RESIZE_MIN_HEIGHT));
    }

    #[test]
    fn resized_rect_clamps_to_work_area_and_keeps_120px_visible() {
        let work = ScreenRect {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1040,
        };
        let start = ScreenRect {
            left: 200,
            top: 100,
            right: 1480,
            bottom: 820,
        };

        // Expanding far beyond work area clamps cleanly to all 4 work-area boundaries
        let expand_tl =
            compute_resized_window_rect(start, ResizeEdge::TopLeft, -1000, -1000, work, false);
        assert_eq!(expand_tl.left, work.left);
        assert_eq!(expand_tl.top, work.top);
        assert_eq!((expand_tl.right, expand_tl.bottom), (start.right, start.bottom));

        let expand_br =
            compute_resized_window_rect(start, ResizeEdge::BottomRight, 1000, 1000, work, false);
        assert_eq!(expand_br.right, work.right);
        assert_eq!(expand_br.bottom, work.bottom);
        assert_eq!((expand_br.left, expand_br.top), (start.left, start.top));

        // Partially offscreen window on the right: shrinking Left edge retains >= 120px visible
        let right_offscreen = ScreenRect {
            left: 1500,
            top: 100,
            right: 2400,
            bottom: 820,
        };
        let shrunk_left =
            compute_resized_window_rect(right_offscreen, ResizeEdge::Left, 400, 0, work, false);
        assert_eq!(shrunk_left.right, right_offscreen.right);
        assert!(work.right - shrunk_left.left >= RESIZE_MIN_VISIBLE_PX);

        // Partially offscreen window on the left: shrinking Right edge retains >= 120px visible
        let left_offscreen = ScreenRect {
            left: -600,
            top: 100,
            right: 400,
            bottom: 820,
        };
        let shrunk_right =
            compute_resized_window_rect(left_offscreen, ResizeEdge::Right, -400, 0, work, false);
        assert_eq!(shrunk_right.left, left_offscreen.left);
        assert!(shrunk_right.right - work.left >= RESIZE_MIN_VISIBLE_PX);
    }

    #[test]
    fn resized_rect_lock_aspect_preserves_16_9_zero_letterbox() {
        let work = ScreenRect {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1040,
        };
        // Exact 16:9 (1280x720)
        let start = ScreenRect {
            left: 200,
            top: 100,
            right: 1480,
            bottom: 820,
        };

        // Corner expand with asymmetric delta locks to 16:9 (1600x900)
        let expanded =
            compute_resized_window_rect(start, ResizeEdge::BottomRight, 320, 100, work, true);
        assert_eq!((expanded.left, expanded.top), (start.left, start.top));
        assert_eq!((expanded.width(), expanded.height()), (1600, 900));

        // Corner over-expand hits work_rect.bottom while staying within 1px of 16:9
        let max_br =
            compute_resized_window_rect(start, ResizeEdge::BottomRight, 2000, 2000, work, true);
        assert!(max_br.right <= work.right && max_br.bottom <= work.bottom);
        let ratio = f64::from(max_br.width()) / f64::from(max_br.height());
        assert!((ratio - (16.0 / 9.0)).abs() < 0.01);

        // TopLeft shrink to minimum hits exact 480x270 with bottom-right anchored
        let min_tl = compute_resized_window_rect(start, ResizeEdge::TopLeft, 2000, 2000, work, true);
        assert_eq!((min_tl.right, min_tl.bottom), (start.right, start.bottom));
        assert_eq!((min_tl.width(), min_tl.height()), (480, 270));

        // Single-edge Right drag with Shift maintains 16:9
        let right_locked =
            compute_resized_window_rect(start, ResizeEdge::Right, -320, 0, work, true);
        assert_eq!(right_locked.left, start.left);
        assert_eq!((right_locked.width(), right_locked.height()), (960, 540));

        // Single-edge Top drag with Shift maintains 16:9 and anchors bottom
        let top_locked =
            compute_resized_window_rect(start, ResizeEdge::Top, 0, 180, work, true);
        assert_eq!(top_locked.bottom, start.bottom);
        assert_eq!((top_locked.width(), top_locked.height()), (960, 540));
    }

    #[test]
    fn resized_rect_lock_aspect_respects_min_dimensions_for_non_16_9_ratios() {
        let work = ScreenRect {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1440,
        };
        // Ultrawide 8:3 window: min height (270) constrains width to 720
        let ultrawide = ScreenRect {
            left: 100,
            top: 100,
            right: 1700,
            bottom: 700,
        };
        let min_uw =
            compute_resized_window_rect(ultrawide, ResizeEdge::BottomRight, -2000, -2000, work, true);
        assert_eq!((min_uw.width(), min_uw.height()), (720, 270));

        // Tall 5:4 window: min width (480) constrains height to 384
        let tall = ScreenRect {
            left: 100,
            top: 100,
            right: 1100,
            bottom: 900,
        };
        let min_tall =
            compute_resized_window_rect(tall, ResizeEdge::TopLeft, 2000, 2000, work, true);
        assert_eq!((min_tall.width(), min_tall.height()), (480, 384));
        assert_eq!((min_tall.right, min_tall.bottom), (tall.right, tall.bottom));
    }

    #[test]
    fn scaled_min_size_protects_expanded_toolbar_capsule_across_dpi_and_small_screens() {
        let qhd_work = ScreenRect {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1392,
        };
        let uhd_work = ScreenRect {
            left: 0,
            top: 0,
            right: 3840,
            bottom: 2100,
        };

        assert_eq!(compute_scaled_min_size(1.0, qhd_work), (480, 270));
        assert_eq!(compute_scaled_min_size(1.25, qhd_work), (600, 338));
        assert_eq!(compute_scaled_min_size(1.5, qhd_work), (720, 405));
        assert_eq!(compute_scaled_min_size(2.0, uhd_work), (960, 540));

        // Invalid scale falls back safely to 100% logical minimum
        assert_eq!(compute_scaled_min_size(f64::NAN, qhd_work), (480, 270));

        // Compact display caps minimum size to available work area
        let compact_work = ScreenRect {
            left: 0,
            top: 0,
            right: 640,
            bottom: 360,
        };
        assert_eq!(compute_scaled_min_size(2.0, compact_work), (640, 360));

        // Shrinking at 150% DPI stops at 720x405 so the 660px physical expanded capsule is never clipped
        let (min_w, min_h) = compute_scaled_min_size(1.5, qhd_work);
        let start = ScreenRect {
            left: 300,
            top: 200,
            right: 1900,
            bottom: 1100,
        };
        let shrunk_free = compute_resized_window_rect_with_min(
            start,
            ResizeEdge::TopLeft,
            3000,
            3000,
            qhd_work,
            false,
            min_w,
            min_h,
        );
        assert_eq!((shrunk_free.width(), shrunk_free.height()), (720, 405));
        assert_eq!((shrunk_free.right, shrunk_free.bottom), (start.right, start.bottom));

        let shrunk_locked = compute_resized_window_rect_with_min(
            start,
            ResizeEdge::BottomRight,
            -3000,
            -3000,
            qhd_work,
            true,
            min_w,
            min_h,
        );
        assert_eq!((shrunk_locked.width(), shrunk_locked.height()), (720, 405));
        assert_eq!((shrunk_locked.left, shrunk_locked.top), (start.left, start.top));
    }

    #[test]
    fn resized_rect_top_edge_does_not_snap_when_window_extends_into_upper_monitor() {
        // Primary monitor work area starts at y=0 while an upper secondary monitor sits at y<0.
        let primary_work = ScreenRect {
            left: 0,
            top: 0,
            right: 1920,
            bottom: 1040,
        };
        // Exact 16:9 (1280x720) window straddling the top boundary into the upper monitor.
        let straddling = ScreenRect {
            left: 200,
            top: -240,
            right: 1480,
            bottom: 480,
        };

        // Dragging Top downward by 40px moves smoothly from -240 to -200 (never snaps down to 0).
        let down_top =
            compute_resized_window_rect(straddling, ResizeEdge::Top, 0, 40, primary_work, false);
        assert_eq!(down_top.top, -200);
        assert_eq!(down_top.bottom, straddling.bottom);

        // Dragging Top further upward clamps cleanly at base.top (-240) instead of snapping to 0.
        let up_top =
            compute_resized_window_rect(straddling, ResizeEdge::Top, 0, -50, primary_work, false);
        assert_eq!(up_top.top, -240);
        assert_eq!(up_top.bottom, straddling.bottom);

        // Corner drag TopLeft preserves smooth motion above y=0.
        let corner = compute_resized_window_rect(
            straddling,
            ResizeEdge::TopLeft,
            20,
            30,
            primary_work,
            false,
        );
        assert_eq!((corner.left, corner.top), (220, -210));
        assert_eq!((corner.right, corner.bottom), (straddling.right, straddling.bottom));

        // Aspect-locked Top shrink moves smoothly without snapping top to primary_work.top (0).
        let locked_top =
            compute_resized_window_rect(straddling, ResizeEdge::Top, 0, 90, primary_work, true);
        assert_eq!(locked_top.bottom, straddling.bottom);
        assert_eq!(locked_top.height(), 630);
        assert_eq!(locked_top.top, -150);

        // Aspect-locked Right shrink keeps the existing top=-240 instead of snapping to 0.
        let locked_right =
            compute_resized_window_rect(straddling, ResizeEdge::Right, -160, 0, primary_work, true);
        assert_eq!(locked_right.left, straddling.left);
        assert_eq!(locked_right.top, -240);
        assert_eq!((locked_right.width(), locked_right.height()), (1120, 630));
    }

    #[test]
    fn corner_edges_lock_aspect_by_default_while_shift_toggles_both_modes() {
        for corner in [
            ResizeEdge::TopLeft,
            ResizeEdge::TopRight,
            ResizeEdge::BottomLeft,
            ResizeEdge::BottomRight,
        ] {
            assert!(should_lock_aspect_for_edge(corner, false));
            assert!(!should_lock_aspect_for_edge(corner, true));
        }
        for side in [
            ResizeEdge::Left,
            ResizeEdge::Right,
            ResizeEdge::Top,
            ResizeEdge::Bottom,
        ] {
            assert!(!should_lock_aspect_for_edge(side, false));
            assert!(should_lock_aspect_for_edge(side, true));
        }
    }

    #[test]
    fn preview_outline_rects_form_four_non_overlapping_hollow_border_strips() {
        let target = ScreenRect {
            left: 120,
            top: 80,
            right: 1720,
            bottom: 980,
        };
        let bars = compute_preview_outline_rects(target, 3);
        // Top, Bottom, Left, Right
        assert_eq!(bars[0], ScreenRect { left: 120, top: 80, right: 1720, bottom: 83 });
        assert_eq!(bars[1], ScreenRect { left: 120, top: 977, right: 1720, bottom: 980 });
        assert_eq!(bars[2], ScreenRect { left: 120, top: 83, right: 123, bottom: 977 });
        assert_eq!(bars[3], ScreenRect { left: 1717, top: 83, right: 1720, bottom: 977 });
        for i in 0..4 {
            assert!(bars[i].is_valid());
            for j in (i + 1)..4 {
                assert!(!rects_overlap(bars[i], bars[j]));
            }
        }
    }

    #[test]
    fn finalize_committed_resize_rect_aligns_even_pixels_and_guards_full_monitor_flip() {
        let mon = ScreenRect {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1600,
        };
        let work = ScreenRect {
            left: 0,
            top: 0,
            right: 2560,
            bottom: 1552,
        };

        // Odd dimensions align cleanly to even pixels while keeping opposite edge anchored
        let odd_br = ScreenRect {
            left: 100,
            top: 100,
            right: 1381, // width 1281 (odd)
            bottom: 821, // height 721 (odd)
        };
        let committed_br = finalize_committed_resize_rect(
            odd_br,
            ResizeEdge::BottomRight,
            work,
            mon,
            480,
            270,
        );
        assert_eq!((committed_br.left, committed_br.top), (100, 100));
        assert_eq!(committed_br.width() % 2, 0);
        assert_eq!(committed_br.height() % 2, 0);
        assert_eq!((committed_br.width(), committed_br.height()), (1280, 720));

        // Free resize matching full monitor (e.g. auto-hidden taskbar) backs off 2px vertically
        // to avoid triggering DXGI exclusive-fullscreen flip promotion flashes.
        let full_mon_drag = finalize_committed_resize_rect(
            mon,
            ResizeEdge::BottomRight,
            mon,
            mon,
            480,
            270,
        );
        assert_eq!(full_mon_drag.width(), 2560);
        assert_eq!(full_mon_drag.height(), 1598);
        assert_eq!(full_mon_drag.height() % 2, 0);
    }
}
