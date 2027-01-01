declare module 'esbuild' {
  export function transform(
    input: string,
    options?: {
      loader?: 'js' | 'jsx' | 'ts' | 'tsx' | 'css' | 'json';
      jsx?: 'transform' | 'preserve' | 'automatic';
      jsxFactory?: string;
      jsxFragment?: string;
      target?: string | string[];
    }
  ): Promise<{ code: string; map: string; warnings: unknown[] }>;
}
