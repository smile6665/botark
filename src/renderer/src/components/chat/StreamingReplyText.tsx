import { memo } from 'react'
import { MarkdownText } from './MarkdownText'

interface StreamingReplyTextProps {
  text: string
  streaming?: boolean
  className?: string
  suppressWorkspaceImages?: boolean
  onFileLinkClick?: (path: string, label: string) => void
  onLinkClick?: (href: string, label: string) => boolean
}

export const StreamingReplyText = memo(function StreamingReplyText({
  text,
  streaming = false,
  className,
  suppressWorkspaceImages,
  onFileLinkClick,
  onLinkClick
}: StreamingReplyTextProps) {
  return (
    <>
      <MarkdownText
        text={text}
        className={className}
        suppressWorkspaceImages={suppressWorkspaceImages}
        onFileLinkClick={onFileLinkClick}
        onLinkClick={onLinkClick}
      />
      {streaming && text ? <span className="stream-caret" aria-hidden /> : null}
    </>
  )
})
