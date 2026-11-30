import type { SVGProps } from 'react';

/**
 * Marcas da Meta em SVG inline (sem dependência externa). Herdam a cor por padrão (`currentColor`);
 * passe `colored` para usar a cor oficial da marca. Decorativas por padrão (`aria-hidden`); passe
 * `title` para que o leitor de tela anuncie o nome.
 */
type BrandIconProps = SVGProps<SVGSVGElement> & { title?: string; colored?: boolean };

const a11yProps = (title?: string) =>
  title ? { role: 'img' as const, 'aria-label': title } : { 'aria-hidden': true as const, focusable: 'false' as const };

export const FacebookIcon = ({ title, colored = false, ...props }: BrandIconProps) => (
  <svg viewBox="0 0 24 24" width="1em" height="1em" {...a11yProps(title)} {...props}>
    {title ? <title>{title}</title> : null}
    <path
      fill={colored ? '#0866FF' : 'currentColor'}
      d="M24 12.07C24 5.41 18.63 0 12 0S0 5.4 0 12.07C0 18.1 4.39 23.1 10.13 24v-8.44H7.08v-3.49h3.04V9.41c0-3.02 1.8-4.7 4.54-4.7 1.31 0 2.68.24 2.68.24v2.97h-1.5c-1.5 0-1.96.93-1.96 1.89v2.26h3.32l-.53 3.5h-2.8V24C19.62 23.1 24 18.1 24 12.07Z"
    />
  </svg>
);

const MESSENGER_BUBBLE =
  'M12 0C5.24 0 0 4.95 0 11.64c0 3.5 1.43 6.52 3.77 8.62.2.18.31.42.32.68l.06 2.13a.96.96 0 0 0 1.35.85l2.38-1.05a.96.96 0 0 1 .64-.05c1.09.3 2.26.46 3.48.46 6.76 0 12-4.95 12-11.64S18.76 0 12 0Z';
const MESSENGER_BOLT =
  'm4.8 15.05 3.52-5.59a1.8 1.8 0 0 1 2.6-.48l2.8 2.1a.72.72 0 0 0 .87 0l3.78-2.87c.5-.38 1.16.22.82.76l-3.52 5.58a1.8 1.8 0 0 1-2.6.48l-2.8-2.1a.72.72 0 0 0-.87 0l-3.78 2.88c-.5.38-1.16-.22-.82-.76Z';

export const MessengerIcon = ({ title, colored = false, ...props }: BrandIconProps) => (
  <svg viewBox="0 0 24 24" width="1em" height="1em" {...a11yProps(title)} {...props}>
    {title ? <title>{title}</title> : null}
    {colored ? (
      <defs>
        <radialGradient id="le-messenger-gradient" cx="19.25%" cy="99.45%" r="108.96%">
          <stop offset="0" stopColor="#0099FF" />
          <stop offset="0.61" stopColor="#A033FF" />
          <stop offset="0.93" stopColor="#FF5280" />
          <stop offset="1" stopColor="#FF7061" />
        </radialGradient>
      </defs>
    ) : null}
    {colored ? (
      <>
        <path fill="url(#le-messenger-gradient)" d={MESSENGER_BUBBLE} />
        <path fill="#FFFFFF" d={MESSENGER_BOLT} />
      </>
    ) : (
      // Monocromático: o raio é um recorte (evenodd), funciona em qualquer fundo e tema.
      <path fill="currentColor" fillRule="evenodd" clipRule="evenodd" d={`${MESSENGER_BUBBLE} ${MESSENGER_BOLT}`} />
    )}
  </svg>
);

export const InstagramIcon = ({ title, colored = false, ...props }: BrandIconProps) => (
  <svg viewBox="0 0 24 24" width="1em" height="1em" {...a11yProps(title)} {...props}>
    {title ? <title>{title}</title> : null}
    {colored ? (
      <defs>
        <radialGradient id="le-instagram-gradient" cx="30%" cy="107%" r="150%">
          <stop offset="0" stopColor="#FDF497" />
          <stop offset="0.05" stopColor="#FDF497" />
          <stop offset="0.45" stopColor="#FD5949" />
          <stop offset="0.6" stopColor="#D6249F" />
          <stop offset="0.9" stopColor="#285AEB" />
        </radialGradient>
      </defs>
    ) : null}
    <path
      fill={colored ? 'url(#le-instagram-gradient)' : 'currentColor'}
      d="M12 2.16c3.2 0 3.58.01 4.85.07 1.17.05 1.8.25 2.23.41.56.22.96.48 1.38.9.42.42.68.82.9 1.38.16.42.36 1.06.41 2.23.06 1.27.07 1.65.07 4.85s-.01 3.58-.07 4.85c-.05 1.17-.25 1.8-.41 2.23-.22.56-.48.96-.9 1.38-.42.42-.82.68-1.38.9-.42.16-1.06.36-2.23.41-1.27.06-1.65.07-4.85.07s-3.58-.01-4.85-.07c-1.17-.05-1.8-.25-2.23-.41a3.72 3.72 0 0 1-1.38-.9 3.72 3.72 0 0 1-.9-1.38c-.16-.42-.36-1.06-.41-2.23C2.17 15.58 2.16 15.2 2.16 12s.01-3.58.07-4.85c.05-1.17.25-1.8.41-2.23.22-.56.48-.96.9-1.38.42-.42.82-.68 1.38-.9.42-.16 1.06-.36 2.23-.41C8.42 2.17 8.8 2.16 12 2.16ZM12 0C8.74 0 8.33.01 7.05.07 5.78.13 4.9.33 4.14.63c-.79.3-1.46.72-2.12 1.38A5.86 5.86 0 0 0 .63 4.14C.33 4.9.13 5.78.07 7.05.01 8.33 0 8.74 0 12s.01 3.67.07 4.95c.06 1.27.26 2.15.56 2.91.3.79.72 1.46 1.38 2.12a5.86 5.86 0 0 0 2.13 1.38c.76.3 1.64.5 2.91.56C8.33 23.99 8.74 24 12 24s3.67-.01 4.95-.07c1.27-.06 2.15-.26 2.91-.56a5.86 5.86 0 0 0 2.12-1.38 5.86 5.86 0 0 0 1.38-2.12c.3-.76.5-1.64.56-2.91.06-1.28.07-1.69.07-4.95s-.01-3.67-.07-4.95c-.06-1.27-.26-2.15-.56-2.91a5.86 5.86 0 0 0-1.38-2.13A5.86 5.86 0 0 0 19.86.63C19.1.33 18.22.13 16.95.07 15.67.01 15.26 0 12 0Zm0 5.84a6.16 6.16 0 1 0 0 12.32 6.16 6.16 0 0 0 0-12.32ZM12 16a4 4 0 1 1 0-8 4 4 0 0 1 0 8Zm6.4-11.85a1.44 1.44 0 1 0 0 2.88 1.44 1.44 0 0 0 0-2.88Z"
    />
  </svg>
);

/** Ícone por canal do ticket/ativo — atalho para quem só tem o enum. */
export const MetaChannelIcon = ({
  channel,
  ...props
}: BrandIconProps & { channel: 'MESSENGER' | 'INSTAGRAM' | 'FACEBOOK' | string }) => {
  if (channel === 'INSTAGRAM') return <InstagramIcon {...props} />;
  if (channel === 'MESSENGER') return <MessengerIcon {...props} />;
  return <FacebookIcon {...props} />;
};

export default MetaChannelIcon;
