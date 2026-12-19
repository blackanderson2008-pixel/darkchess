import './style.css';
import { loadBanqiWeb } from './engine/webLoader';
import { GameController } from './game/controller';
import { BanqiAppView } from './ui/app';

async function bootstrap(): Promise<void> {
  const root = document.getElementById('app');
  if (!root) return;

  try {
    const wasmMod = await loadBanqiWeb();
    const controller = new GameController(wasmMod);
    new BanqiAppView(root, controller);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    root.innerHTML = `
      <div class="boot-screen">
        <h2>載入暗棋 WASM 引擎失敗</h2>
        <p>${msg}</p>
      </div>
    `;
  }
}

void bootstrap();
