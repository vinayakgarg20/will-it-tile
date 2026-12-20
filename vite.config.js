export default {
  base: process.env.BASE ?? '/',
  build: { target: 'es2022' },
  worker: { format: 'es' },
  optimizeDeps: { include: ['@cornerstonejs/codec-openjpeg/decodewasmjs'] },
};
