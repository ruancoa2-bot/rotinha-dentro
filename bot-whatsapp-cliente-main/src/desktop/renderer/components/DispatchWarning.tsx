import { AlertTriangle } from "lucide-react";
import type { BotSnapshot } from "../../../shared/types";
import { isRouteDeleted } from "../../../shared/routeLifecycle";

export function DispatchWarning({ snapshot, now }: { snapshot: BotSnapshot; now: number }) {
  if (snapshot.monitoringEnabled || snapshot.imageUsage?.paymentBlocked) return null;
  const route = snapshot.routeDispatches?.find(item => item.mode === "target"
    && item.groupJid === snapshot.config.grupoAlvoJid
    && (item.trigger === "automatic" || item.trigger === "manual"));
  if (!route || isRouteDeleted(route) || (route.status !== "failed" && route.status !== "partial")) return null;
  const finished = Date.parse(route.dispatchTimeline?.finishedAt || route.createdAt);
  if (!Number.isFinite(finished) || Math.abs(now - finished) > 10 * 60_000) return null;
  const ambiguous = route.dispatchTimeline?.unconfirmedMessages?.length;
  const refused = route.dispatchTimeline?.events?.some(event => event.label === "Recusa 420");
  const heading = route.confirmedCount > 0
    ? `WhatsApp aceitou ${route.confirmedCount} de ${route.totalCount} mensagens`
    : ambiguous ? "Envio sem confirmação" : refused ? "WhatsApp recusou a mensagem (420)" : "Nenhum envio confirmado";
  return (
    <section className="dispatch-warning" role="alert">
      <AlertTriangle size={20} aria-hidden="true" />
      <div>
        <strong>{heading}</strong>
        <small>{route.groupName} · {new Date(finished).toLocaleTimeString("pt-BR")}</small>
        <span>{ambiguous || route.confirmedCount > 0
          ? "Confira as mensagens no grupo antes de reenviar. Pode haver confirmações a caminho."
          : "Confira o grupo e a Timeline antes de tentar novamente."}</span>
      </div>
    </section>
  );
}
