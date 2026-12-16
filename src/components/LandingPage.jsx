import React from 'react';
import { Link2, ListVideo, Play, HardDrive, Magnet, Cloud } from 'lucide-react';
import ProjectorBeam from './ProjectorBeam';

/**
 * Logged-out cinema landing page.
 * Hero inside the projector beam -> 3-step sequence -> supported sources.
 */
export default function LandingPage({ onSignIn, reduceMotion = false }) {
  const steps = [
    {
      num: '01',
      icon: Link2,
      title: 'Paste a link',
      desc: 'Drop a BitTorrent magnet, .torrent file, Google Drive share link, or OneDrive link.',
    },
    {
      num: '02',
      icon: ListVideo,
      title: 'Pick a file',
      desc: 'Multi-file torrents list every video and subtitle track so you choose what plays.',
    },
    {
      num: '03',
      icon: Play,
      title: 'Press play',
      desc: 'Stream directly when your browser supports it, or switch seamlessly to server transcoding.',
    },
  ];

  const sources = [
    {
      icon: Magnet,
      title: 'BitTorrent magnets and .torrent files',
      desc: 'Sequential piece scheduling starts playback in seconds and picks up where you left off.',
    },
    {
      icon: HardDrive,
      title: 'Google Drive',
      desc: 'Stream large personal or shared MP4 and MKV files without downloading them first.',
    },
    {
      icon: Cloud,
      title: 'OneDrive',
      desc: 'Paste a shared OneDrive video link and watch in the same cinema player.',
    },
  ];

  return (
    <div className="landing-page">
      <section className="landing-hero">
        <ProjectorBeam reduceMotion={reduceMotion} />
        <div className="landing-hero-inner">
          <h1>Cinema from any link, straight to your screen.</h1>
          <p className="landing-lead">
            Paste a magnet, Google Drive or OneDrive link and press play. Your watch progress stays synced across your devices.
          </p>
          <div className="landing-cta-row">
            <button type="button" className="cinema-primary-btn" onClick={onSignIn}>
              <Play size={16} fill="currentColor" />
              <span>Sign in to watch</span>
            </button>
          </div>
        </div>
      </section>

      <section className="landing-section landing-sequence" aria-labelledby="landing-steps-heading">
        <h2 id="landing-steps-heading">From link to screening in three steps</h2>
        <ol className="sequence-grid">
          {steps.map((step) => {
            const Icon = step.icon;
            return (
              <li key={step.num} className="sequence-item landing-reveal">
                <div className="sequence-num tabular">{step.num}</div>
                <Icon size={20} className="sequence-icon" aria-hidden="true" />
                <h3>{step.title}</h3>
                <p>{step.desc}</p>
              </li>
            );
          })}
        </ol>
      </section>

      <section className="landing-section landing-sources" aria-labelledby="landing-sources-heading">
        <h2 id="landing-sources-heading">Supported sources</h2>
        <div className="sources-grid">
          {sources.map((src) => {
            const Icon = src.icon;
            return (
              <div key={src.title} className="source-item landing-reveal">
                <Icon size={20} className="source-icon" aria-hidden="true" />
                <h3>{src.title}</h3>
                <p>{src.desc}</p>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
