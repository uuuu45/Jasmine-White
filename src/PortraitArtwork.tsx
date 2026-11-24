import type { CSSProperties } from 'react'
import type { BackgroundPlacement, PortraitImage } from './workspaceBackground'

export function PortraitArtwork({ portrait, placement }: { portrait: PortraitImage; placement?: BackgroundPlacement }) {
  const [left, top, right, bottom] = portrait.bounds
  const width = right - left
  const height = bottom - top
  const style = {
    '--artwork-ratio': width / height,
    transform: placement ? `scale(${placement.mirror ? -1 : 1}, ${placement.flip ? -1 : 1})` : undefined,
  } as CSSProperties

  return <span className="portrait-artwork" style={style} aria-hidden="true">
    <img src={portrait.image} alt="" draggable={false} style={{
      width: `${100 * portrait.size[0] / width}%`,
      left: `${-100 * left / width}%`,
      top: `${-100 * top / height}%`,
    }} />
  </span>
}
