const test = require("node:test");
const assert = require("node:assert/strict");
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { DispatchWarning } = require("../dist/desktop/renderer/components/DispatchWarning");

const now = Date.now();
const route = { groupJid: "test@g.us", groupName: "Rotas", mode: "target", trigger: "automatic", createdAt: new Date(now).toISOString(),
  confirmedCount: 0, totalCount: 1, status: "failed", dispatchTimeline: { events: [{ label: "Recusa 420" }] } };
function render(latest = route, overrides = {}) {
  const snapshot = { config: { grupoAlvoJid: route.groupJid }, routeDispatches: [latest], ...overrides };
  return renderToStaticMarkup(createElement(DispatchWarning, { snapshot, now }));
}

test("aviso de recusa distingue incerteza e envio parcial e some após o recibo", () => {
  assert.match(render(), /WhatsApp recusou a mensagem \(420\)/);
  const uncertain = { ...route, dispatchTimeline: { ...route.dispatchTimeline, unconfirmedMessages: [1] } };
  assert.match(render(uncertain), /Envio sem confirmação/);
  assert.doesNotMatch(render(uncertain), /420/);
  assert.match(render({ ...route, status: "partial", totalCount: 2, confirmedCount: 1 }), /aceitou 1 de 2/);
  assert.equal(render(route, { routeDispatches: [{ ...route, status: "sent", confirmedCount: 1 }, route] }), "");
});

test("aviso não sobrepõe operação armada nem mostra disparo antigo, apagado, simulado ou de outro grupo", () => {
  assert.equal(render(route, { monitoringEnabled: true }), "");
  for (const patch of [{ trigger: "simulation" }, { groupJid: "outro@g.us" }, { decisionStatus: "deleted" },
    { status: "sending" }, { createdAt: new Date(now - 11 * 60_000).toISOString() }]) {
    assert.equal(render({ ...route, ...patch }), "");
  }
});
