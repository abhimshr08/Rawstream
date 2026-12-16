import React, { useEffect, useRef } from 'react';

/**
 * Diagonal projector light cone with gentle drifting dust motes.
 * Pauses canvas animation while video plays, when the tab is hidden,
 * or when reduced motion is active (OS or in-app setting).
 */
export default function ProjectorBeam({ paused = false, reduceMotion = false }) {
  const canvasRef = useRef(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (paused || reduceMotion || prefersReduced) {
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      return undefined;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    let rafId = 0;
    let width = 0;
    let height = 0;

    const motes = Array.from({ length: 26 }, () => ({
      x: Math.random(),
      y: Math.random(),
      r: 0.7 + Math.random() * 1.4,
      vx: 0.00018 + Math.random() * 0.00025,
      vy: (Math.random() - 0.5) * 0.00014,
      alpha: 0.16 + Math.random() * 0.36,
      phase: Math.random() * Math.PI * 2,
    }));

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = Math.max(1, Math.floor(rect.width));
      height = Math.max(1, Math.floor(rect.height));
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    window.addEventListener('resize', resize);

    let last = performance.now();
    const render = (now) => {
      if (document.hidden) {
        rafId = 0;
        return;
      }
      const dt = Math.min(64, now - last);
      last = now;

      ctx.clearRect(0, 0, width, height);
      for (const m of motes) {
        m.x += m.vx * dt * 0.08;
        m.y += m.vy * dt * 0.08;
        m.phase += dt * 0.0012;
        if (m.x > 1.05) m.x = -0.05;
        if (m.y > 1.05) m.y = -0.05;
        if (m.y < -0.05) m.y = 1.05;

        const px = m.x * width;
        const py = m.y * height;
        // Fade motes gently outside the diagonal beam corridor
        const beamDistance = Math.abs(py - px * 0.36 - height * 0.06) / Math.max(180, height * 0.65);
        const visibility = Math.max(0, 1 - beamDistance);
        if (visibility <= 0.02) continue;

        const twinkle = 0.65 + 0.35 * Math.sin(m.phase);
        ctx.fillStyle = `rgba(255, 196, 107, ${(m.alpha * visibility * twinkle).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(px, py, m.r, 0, Math.PI * 2);
        ctx.fill();
      }
      rafId = requestAnimationFrame(render);
    };

    const onVisibility = () => {
      if (document.hidden) {
        if (rafId) cancelAnimationFrame(rafId);
        rafId = 0;
      } else if (!rafId) {
        last = performance.now();
        rafId = requestAnimationFrame(render);
      }
    };

    document.addEventListener('visibilitychange', onVisibility);
    rafId = requestAnimationFrame(render);

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [paused, reduceMotion]);

  return (
    <div
      className={`projector-beam-layer ${paused ? 'is-paused' : ''} ${reduceMotion ? 'is-reduced' : ''}`}
      aria-hidden="true"
    >
      <div className="projector-cone" />
      <canvas ref={canvasRef} className="projector-dust-canvas" />
    </div>
  );
}
