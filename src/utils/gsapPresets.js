import gsap from 'gsap';

export function prefersReducedMotion() {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function resolveTargets(target) {
  if (!target) return [];
  return gsap.utils.toArray(target).filter(Boolean);
}

export function animateModalOpen(target, reduceMotion = false) {
  if (reduceMotion || prefersReducedMotion()) return null;
  const els = resolveTargets(target);
  if (els.length === 0) return null;
  return gsap.fromTo(
    els,
    { y: 18, scale: 0.955, opacity: 0 },
    { y: 0, scale: 1, opacity: 1, duration: 0.36, ease: 'power3.out', clearProps: 'transform,opacity' }
  );
}

export function animateStaggerUp(targets, { y = 14, duration = 0.4, stagger = 0.045, delay = 0, reduceMotion = false } = {}) {
  if (reduceMotion || prefersReducedMotion()) return null;
  const els = resolveTargets(targets);
  if (els.length === 0) return null;
  return gsap.fromTo(
    els,
    { y, opacity: 0 },
    { y: 0, opacity: 1, duration, stagger, delay, ease: 'power3.out', clearProps: 'transform,opacity' }
  );
}

export function animatePlayerStageIn(target, reduceMotion = false) {
  if (reduceMotion || prefersReducedMotion()) return null;
  const els = resolveTargets(target);
  if (els.length === 0) return null;
  return gsap.fromTo(
    els,
    { y: 14, scale: 0.985, opacity: 0 },
    { y: 0, scale: 1, opacity: 1, duration: 0.45, ease: 'power3.out', clearProps: 'transform,opacity' }
  );
}
