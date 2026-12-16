import React, { useEffect, useRef } from 'react';

/**
 * Full-viewport interactive flowing liquid-light backdrop.
 * Smoothly tracks the mouse pointer with spring physics so Liquid Glass
 * surfaces visibly refract shifting amber, velvet, and cool haze behind them.
 * Pauses animation when video plays, tab is hidden, or motion is reduced.
 */
export default function FluidCinemaBackdrop({ paused = false, reduceMotion = false }) {
  const canvasRef = useRef(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const staticMode = paused || reduceMotion || prefersReduced;

    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    let rafId = 0;
    let width = 0;
    let height = 0;

    // Pointer spring state (normalized 0..1)
    const pointer = { targetX: 0.52, targetY: 0.34, x: 0.52, y: 0.34, active: false };

    const orbs = [
      { bx: 0.24, by: 0.22, r: 0.44, color: [255, 196, 107], alpha: 0.28, sx: 0.00022, sy: 0.00017, phase: 0.2, follow: 0.28 }, // Projector Beam amber
      { bx: 0.78, by: 0.28, r: 0.48, color: [152, 29, 62], alpha: 0.34, sx: 0.00019, sy: 0.00021, phase: 1.9, follow: -0.18 },  // Velvet crimson
      { bx: 0.54, by: 0.72, r: 0.52, color: [92, 133, 230], alpha: 0.26, sx: 0.00016, sy: 0.00014, phase: 3.4, follow: 0.22 },   // Spatial cool haze
      { bx: 0.16, by: 0.76, r: 0.40, color: [122, 21, 48], alpha: 0.26, sx: 0.00014, sy: 0.00023, phase: 4.8, follow: 0.14 },   // Deep velvet
      { bx: 0.82, by: 0.82, r: 0.38, color: [185, 204, 245], alpha: 0.16, sx: 0.00021, sy: 0.00015, phase: 2.5, follow: -0.12 }, // Crisp rim haze
    ];

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      width = Math.max(1, window.innerWidth);
      height = Math.max(1, window.innerHeight);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    const drawFrame = (now) => {
      // Smooth spring towards pointer
      pointer.x += (pointer.targetX - pointer.x) * 0.06;
      pointer.y += (pointer.targetY - pointer.y) * 0.06;

      ctx.fillStyle = '#070A17';
      ctx.fillRect(0, 0, width, height);

      ctx.globalCompositeOperation = 'screen';
      const minDim = Math.max(width, height);

      for (const orb of orbs) {
        const driftX = staticMode ? 0 : Math.sin(now * orb.sx + orb.phase) * 0.09;
        const driftY = staticMode ? 0 : Math.cos(now * orb.sy + orb.phase) * 0.08;
        const pxOffset = (pointer.x - 0.5) * orb.follow;
        const pyOffset = (pointer.y - 0.5) * orb.follow;

        const cx = (orb.bx + driftX + pxOffset) * width;
        const cy = (orb.by + driftY + pyOffset) * height;
        const radius = orb.r * minDim;

        const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
        const [r, g, b] = orb.color;
        grad.addColorStop(0, `rgba(${r}, ${g}, ${b}, ${orb.alpha})`);
        grad.addColorStop(0.45, `rgba(${r}, ${g}, ${b}, ${(orb.alpha * 0.42).toFixed(3)})`);
        grad.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);

        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(cx, cy, radius, 0, Math.PI * 2);
        ctx.fill();
      }

      // Pointer spotlight lens glow
      if (pointer.active && !staticMode) {
        const lx = pointer.x * width;
        const ly = pointer.y * height;
        const lr = minDim * 0.28;
        const lens = ctx.createRadialGradient(lx, ly, 0, lx, ly, lr);
        lens.addColorStop(0, 'rgba(255, 196, 107, 0.14)');
        lens.addColorStop(0.5, 'rgba(185, 204, 245, 0.06)');
        lens.addColorStop(1, 'rgba(185, 204, 245, 0)');
        ctx.fillStyle = lens;
        ctx.beginPath();
        ctx.arc(lx, ly, lr, 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.globalCompositeOperation = 'source-over';
    };

    resize();
    drawFrame(performance.now());

    if (staticMode) {
      window.addEventListener('resize', () => {
        resize();
        drawFrame(performance.now());
      });
      return () => {};
    }

    const onPointerMove = (e) => {
      pointer.active = true;
      pointer.targetX = e.clientX / Math.max(1, window.innerWidth);
      pointer.targetY = e.clientY / Math.max(1, window.innerHeight);
    };

    const tick = (now) => {
      if (document.hidden) {
        rafId = 0;
        return;
      }
      drawFrame(now);
      rafId = requestAnimationFrame(tick);
    };

    const onVisibility = () => {
      if (document.hidden) {
        if (rafId) cancelAnimationFrame(rafId);
        rafId = 0;
      } else if (!rafId) {
        rafId = requestAnimationFrame(tick);
      }
    };

    window.addEventListener('resize', resize);
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);
    rafId = requestAnimationFrame(tick);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [paused, reduceMotion]);

  return (
    <div className="fluid-backdrop-layer" aria-hidden="true">
      <canvas ref={canvasRef} className="fluid-backdrop-canvas" />
      <div className="fluid-grain-overlay" />
    </div>
  );
}
