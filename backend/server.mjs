/* =========================================================================
 *  今天吃啥 · 智能体 —— 本地 / 云服务器入口
 *  组装好的 Express 应用在 app.js 里，这里只负责监听端口。
 *  启动：npm install && npm start  →  http://localhost:3000
 * ========================================================================= */
import 'dotenv/config';
import app from './app.mjs';

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, () => {
  console.log('✅ 后端已启动：http://localhost:' + PORT);
  console.log('   健康检查：http://localhost:' + PORT + '/api/health');
});
