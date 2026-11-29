// Tailwind gerado no build (antes vinha do CDN cdn.tailwindcss.com, que não é para produção).
//
// TEMA CLARO: o site foi escrito com classes do tema escuro (bg-slate-950 no fundo, bg-slate-900 nos
// cartões, border-slate-800, text-slate-200, text-emerald-400...). Em vez de reescrever as ~900 classes,
// cada uma ganha aqui um valor claro, separado por tipo de uso (fundo, borda, texto, degradê):
//   fundo da página / campos (bg-slate-950)  -> cinza bem claro
//   cartões (bg-slate-900)                   -> branco
//   bordas (border-slate-800)                -> cinza suave
//   texto principal (text-slate-100/200)     -> quase preto
//   texto secundário (text-slate-400/500)    -> cinza médio legível
//   acentos (text-emerald-400, rose-400...)  -> tom mais forte, legível no branco
// O texto escuro dos botões coloridos (text-slate-950) continua escuro.
import colors from 'tailwindcss/colors';

const { slate, emerald, rose, amber, sky, teal } = colors;

// Fundos
const fundoSlate = {
  ...slate,
  950: '#f6f8fb', // fundo da página e dos campos
  900: '#ffffff', // cartões
  800: '#f1f5f9', // botões secundários, chips
  700: '#e2e8f0', // hover de botões secundários
  600: '#cbd5e1'
};

// Tons "escuros" de acento usados como fundo suave (bg-emerald-950/40 etc.) viram tons claros
const fundoAcento = (c) => ({ ...c, 950: c[50], 900: c[100] });

// Bordas
const bordaSlate = {
  ...slate,
  800: '#e6eaf0', // borda padrão, bem suave
  700: '#cbd5e1'  // borda no hover
};
const bordaAcento = (c) => ({ ...c, 950: c[100], 900: c[200] });

// Textos (no escuro, número menor = mais claro; no claro, precisa ser mais escuro)
const textoSlate = {
  ...slate,
  50: '#0f172a',
  100: '#0f172a', // títulos
  200: '#1e293b', // texto principal
  300: '#334155',
  400: '#5b6b80', // texto secundário
  500: '#6f7d92', // texto mais discreto
  600: '#94a3b8'
  // 950 fica como no original: texto escuro sobre botões verdes/amarelos
};
const textoAcento = (c) => ({ ...c, 200: c[700], 300: c[700], 400: c[600] });

// Degradês (from-/via-/to-)
const degradeSlate = { ...slate, 950: '#f6f8fb', 900: '#ffffff', 800: '#f1f5f9' };
const degradeAcento = (c) => ({ ...c, 950: c[50], 900: c[100] });

/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      backgroundColor: {
        slate: fundoSlate,
        emerald: fundoAcento(emerald),
        rose: fundoAcento(rose),
        amber: fundoAcento(amber),
        sky: fundoAcento(sky),
        teal: fundoAcento(teal)
      },
      borderColor: {
        slate: bordaSlate,
        emerald: bordaAcento(emerald),
        rose: bordaAcento(rose),
        amber: bordaAcento(amber),
        sky: bordaAcento(sky)
      },
      textColor: {
        slate: textoSlate,
        emerald: textoAcento(emerald),
        rose: textoAcento(rose),
        amber: textoAcento(amber),
        sky: textoAcento(sky)
      },
      gradientColorStops: {
        slate: degradeSlate,
        emerald: degradeAcento(emerald),
        amber: degradeAcento(amber)
      },
      // Sombras mais leves (as padrão foram feitas para o fundo escuro e ficam pesadas no claro)
      boxShadow: {
        sm: '0 1px 2px 0 rgb(15 23 42 / 0.04)',
        DEFAULT: '0 1px 3px 0 rgb(15 23 42 / 0.06)',
        md: '0 2px 8px -2px rgb(15 23 42 / 0.06)',
        lg: '0 4px 14px -4px rgb(15 23 42 / 0.07)',
        xl: '0 6px 20px -6px rgb(15 23 42 / 0.08)',
        '2xl': '0 10px 30px -10px rgb(15 23 42 / 0.10)'
      }
    }
  },
  plugins: []
};
