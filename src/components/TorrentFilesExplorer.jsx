import React, { useRef } from 'react';
import { Play, Download, Video, Check } from 'lucide-react';
import { useGSAP } from '@gsap/react';
import { animateStaggerUp } from '../utils/gsapPresets';

export default function TorrentFilesExplorer({ torrentInfo, onPlayFile, currentVideo, apiBaseUrl = '' }) {
  const containerRef = useRef(null);
  const fileCount = torrentInfo?.files?.length || 0;

  useGSAP(() => {
    if (!containerRef.current) return;
    animateStaggerUp('.file-row', { y: 10, duration: 0.32, stagger: 0.03 });
  }, { scope: containerRef, dependencies: [torrentInfo?.infoHash, fileCount] });

  if (!torrentInfo || !torrentInfo.files) return null;

  const isPlayableVideo = (filename) => {
    const name = filename.toLowerCase();
    return name.endsWith('.mp4') || name.endsWith('.webm') || name.endsWith('.mkv') ||
           name.endsWith('.avi') || name.endsWith('.mov') || name.endsWith('.ogv') ||
           name.endsWith('.m4v') || name.endsWith('.ts');
  };

  // Only show when the torrent contains multiple playable videos (e.g. season pack)
  const videoFiles = torrentInfo.files.filter((f) => isPlayableVideo(f.name));
  if (videoFiles.length <= 1) return null;

  const formatBytes = (bytes, decimals = 2) => {
    if (bytes === 0 || isNaN(bytes)) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
  };

  const getDownloadUrl = (fileIndex) => {
    return `${apiBaseUrl}/api/torrent/stream?infoHash=${encodeURIComponent(torrentInfo.infoHash)}&fileIndex=${fileIndex}`;
  };

  return (
    <div ref={containerRef} className="torrent-files-card glass-panel">
      <div className="stats-header" style={{ marginBottom: '0.85rem', borderBottom: '1px solid rgba(15, 23, 42, 0.08)', paddingBottom: '0.65rem' }}>
        <h4 style={{ margin: 0, fontSize: '0.95rem', fontWeight: '600', color: 'var(--ink)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
          <Video size={16} style={{ color: 'var(--velvet)' }} />
          Videos in Torrent ({videoFiles.length})
        </h4>
      </div>
      <div className="files-list" style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', maxHeight: '250px', overflowY: 'auto', paddingRight: '0.25rem' }}>
        {videoFiles.map((file) => {
          const isCurrentlyPlaying = currentVideo && currentVideo.title === file.name;

          return (
            <div
              key={file.index}
              className={`file-row ${isCurrentlyPlaying ? 'active' : ''}`}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '0.65rem 0.85rem',
                borderRadius: '14px',
                background: isCurrentlyPlaying ? 'rgba(99, 102, 241, 0.10)' : 'rgba(255, 255, 255, 0.72)',
                border: isCurrentlyPlaying ? '1px solid rgba(99, 102, 241, 0.32)' : '1px solid rgba(15, 23, 42, 0.07)',
                transition: 'all 0.2s',
                gap: '1rem'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', minWidth: 0, flex: 1 }}>
                <Video size={14} style={{ color: isCurrentlyPlaying ? 'var(--velvet)' : 'var(--ash)', flexShrink: 0 }} />
                <span
                  className="file-name text-xs"
                  style={{
                    color: 'var(--ink)',
                    fontWeight: isCurrentlyPlaying ? '600' : '500',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis'
                  }}
                  title={file.name}
                >
                  {file.name}
                </span>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexShrink: 0 }}>
                <span className="file-size text-xs" style={{ color: 'var(--ash)', fontSize: '0.75rem' }}>
                  {formatBytes(file.length)}
                </span>

                <div style={{ display: 'flex', gap: '0.35rem' }}>
                  <button
                    type="button"
                    disabled={isCurrentlyPlaying}
                    onClick={() => onPlayFile(torrentInfo, file)}
                    className={`btn-action stream ${isCurrentlyPlaying ? 'active' : ''}`}
                    title={isCurrentlyPlaying ? 'Currently playing' : 'Stream this video'}
                    style={{
                      padding: '0.32rem 0.65rem',
                      fontSize: '0.75rem',
                      fontWeight: '600',
                      borderRadius: '999px',
                      background: isCurrentlyPlaying ? 'rgba(99, 102, 241, 0.16)' : 'rgba(99, 102, 241, 0.10)',
                      color: 'var(--velvet)',
                      border: '1px solid rgba(99, 102, 241, 0.20)',
                      cursor: isCurrentlyPlaying ? 'default' : 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.3rem',
                      transition: 'all 0.2s'
                    }}
                  >
                    {isCurrentlyPlaying ? <Check size={10} /> : <Play size={10} fill="currentColor" />}
                    <span>{isCurrentlyPlaying ? 'Playing' : 'Stream'}</span>
                  </button>

                  <a
                    href={getDownloadUrl(file.index)}
                    download={file.name}
                    className="btn-action download"
                    title="Download file directly"
                    style={{
                      padding: '0.32rem 0.65rem',
                      fontSize: '0.75rem',
                      fontWeight: '600',
                      borderRadius: '999px',
                      background: 'rgba(15, 23, 42, 0.05)',
                      color: 'var(--ink-soft)',
                      border: '1px solid rgba(15, 23, 42, 0.08)',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: '0.3rem',
                      textDecoration: 'none',
                      transition: 'all 0.2s'
                    }}
                  >
                    <Download size={10} />
                    <span>Save</span>
                  </a>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
