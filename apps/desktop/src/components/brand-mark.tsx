import { cn } from '@/lib/utils'

const assetPath = (path: string) => `${import.meta.env.BASE_URL}${path.replace(/^\/+/, '')}`

// Brand badge: the Savant orbital mark, painted in the accent colour and masked so the single
// asset follows the accent picked in Settings (the same colour as the rest of the brand gesture).
export function BrandMark({ className, ...props }: React.ComponentProps<'span'>) {
  const url = `url(${assetPath('savant-mark.png')})`
  const style: React.CSSProperties = {
    background: 'var(--portal-raw-accent, #a8841c)',
    maskImage: url,
    maskPosition: 'center',
    maskRepeat: 'no-repeat',
    maskSize: 'contain',
    WebkitMaskImage: url,
    WebkitMaskPosition: 'center',
    WebkitMaskRepeat: 'no-repeat',
    WebkitMaskSize: 'contain'
  }

  return <span className={cn('inline-flex size-14 shrink-0 items-center justify-center', className)} style={style} {...props} />
}
