import type { ComponentPropsWithoutRef } from 'react';
import claude from './provider-assets/claude.svg';
import deepseek from './provider-assets/deepseek.png';
import drive from './provider-assets/drive.png';
import dropbox from './provider-assets/dropbox.svg';
import gemini from './provider-assets/gemini.png';
import google from './provider-assets/google.png';
import kimiLight from './provider-assets/kimi-light.svg';
import kimiDark from './provider-assets/kimi-dark.svg';
import minimax from './provider-assets/minimax.png';
import mistral from './provider-assets/mistral.png';
import openaiBlack from './provider-assets/openai-black.svg';
import openaiWhite from './provider-assets/openai-white.svg';
import qwen from './provider-assets/qwen.png';
import zai from './provider-assets/zai.png';

const logos = {
  claude: [claude],
  deepseek: [deepseek],
  drive: [drive],
  dropbox: [dropbox],
  gemini: [gemini],
  glm: [zai],
  google: [google],
  kimi: [kimiLight, kimiDark],
  minimax: [minimax],
  mistral: [mistral],
  openai: [openaiBlack, openaiWhite],
  qwen: [qwen],
} as const;

export type ProviderBrand = keyof typeof logos;

export function ProviderLogo({ brand }: { brand: ProviderBrand }) {
  const [light, dark] = logos[brand];
  return (
    <span className="plip-provider-logo" data-provider-brand={brand} aria-hidden="true">
      <img src={light} alt="" className={dark ? 'plip-brand-light' : undefined} />
      {dark && <img src={dark} alt="" className="plip-brand-dark" />}
    </span>
  );
}

export function ProviderSignInButton({ brand, children, ...props }:
  Omit<ComponentPropsWithoutRef<'button'>, 'type' | 'className'> & { brand: ProviderBrand }) {
  return (
    <button {...props} type="button" className={`plip-provider-sign-in plip-brand-${brand}`} data-provider-brand={brand}>
      <ProviderLogo brand={brand} />
      {children}
    </button>
  );
}
