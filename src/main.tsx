import { createRoot } from 'react-dom/client';
// Self-hosted zero-CDN bundled fonts
import '@fontsource/inclusive-sans/400.css';
import '@fontsource/inclusive-sans/500.css';
import '@fontsource/inclusive-sans/600.css';
import '@fontsource/inclusive-sans/700.css';
import '@fontsource/plus-jakarta-sans/400.css';
import '@fontsource/plus-jakarta-sans/500.css';
import '@fontsource/plus-jakarta-sans/600.css';
import '@fontsource/plus-jakarta-sans/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/jetbrains-mono/600.css';
import './index.css';
import App from './App.tsx';

createRoot(document.getElementById('root')!).render(<App />);
