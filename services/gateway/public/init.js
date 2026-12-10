// Servis sözleşmeleri gateway üzerinden tek Swagger UI'da; "Try it out" istekleri /api önekiyle gateway'e gider.
window.ui = SwaggerUIBundle({
  urls: [
    { url: '/docs/specs/gateway.yaml', name: 'Gateway' },
    { url: '/docs/specs/auth.yaml', name: 'Auth Service' },
    { url: '/docs/specs/wallet.yaml', name: 'Wallet Service' },
    { url: '/docs/specs/transfer.yaml', name: 'Transfer Service (Saga)' },
    { url: '/docs/specs/audit.yaml', name: 'Audit Service' },
  ],
  dom_id: '#swagger-ui',
  presets: [SwaggerUIBundle.presets.apis, SwaggerUIStandalonePreset],
  layout: 'StandaloneLayout',
  requestInterceptor: (req) => {
    const u = new URL(req.url, location.origin);
    if (!u.pathname.startsWith('/docs') && !u.pathname.startsWith('/api') && u.pathname !== '/health') {
      req.url = location.origin + '/api' + u.pathname + u.search;
    }
    return req;
  },
});
