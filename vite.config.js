import { defineConfig } from 'vite';

export default defineConfig({
    // Relative asset paths, so the same build works at / (local preview) and at
    // /splat-shadows/ (GitHub Pages project site).
    base: './',
    build: { target: 'es2022' } // top-level await
});
