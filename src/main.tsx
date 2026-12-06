import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { db, ensureBuiltinCategories } from './db';

// 请求持久化存储，降低浏览器在空间不足时清除数据的概率
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
db.open().then(() => ensureBuiltinCategories()).catch((e) => console.error(e));

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
