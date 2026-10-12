/** Relays native link deliveries between sessions on one unchanged graph. */
export function createRelaySessionClass(core, BaseSession = core.Session) {
 return class RelaySession extends BaseSession {
  relay = null;
  returnTo = null;

  configureRelay({id, correlation, attempt = 1, target, ingress, returns, scope, accept, signal, observe = () => {}}) {
   if (this.relay) throw new Error('A relay is already configured for this session');
   if (target === this || target.graph !== this.graph) throw new Error('Relay sessions must be distinct and share the graph');
   for (const index of [...ingress, ...returns]) {
    if (!Number.isInteger(index) || !this.graph.links[index]) throw new Error('Unknown relay boundary link');
   }
   const record = {id, correlation, attempt, source: this, target, ingress: new Set(ingress), returns: new Set(returns), scope,
    accept, signal, observe, received: new Set(), returned: new Set(), status: 'prepared', accepted: false};
   if (!record.ingress.size || !record.returns.size) throw new Error('A relay requires ingress and return links');
   this.relay = record;
   target.returnTo = record;
   return record;
  }

  acceptReturn({id, correlation, attempt, ref}) {
   const record = this.relay;
   if (!record || id !== record.id || correlation !== record.correlation || attempt !== record.attempt) throw new Error('Stale or uncorrelated relay result');
   if (!record.accepted || record.status !== 'running') throw new Error('Relay is not awaiting a result');
   if (record.signal?.aborted) throw new Error('Relay was cancelled');
   if (!record.returns.has(ref.linkIndex)) throw new Error('Undeclared relay return destination');
   if (record.returned.has(ref.linkIndex)) throw new Error('Duplicate relay result');
   // Use the source session buffers and its native domain-transition delivery.
   this.deliverLinkRef(ref);
   record.returned.add(ref.linkIndex);
   record.observe({kind: 'relay-return', relay: id, correlation, attempt, destination: this.graph.links[ref.linkIndex].ofin.id});
  }

  async deliverLinkRefsAsync(refs, t) {
   const incoming = this.returnTo;
   if (incoming) {
    if (incoming.signal?.aborted) throw new Error('Relay was cancelled');
    for (const ref of refs) {
     if (incoming.returns.has(ref.linkIndex)) incoming.source.acceptReturn({id: incoming.id, correlation: incoming.correlation, attempt: incoming.attempt, ref});
     else this.deliverLinkRef(ref);
    }
    return;
   }
   const record = this.relay;
   if (!record) {for (const ref of refs) this.deliverLinkRef(ref); return;}
   const crossing = [];
   for (const ref of refs) {
    if (record.ingress.has(ref.linkIndex)) crossing.push(ref);
    else this.deliverLinkRef(ref);
   }
   if (!crossing.length) return;
   if (record.status !== 'prepared') throw new Error('Relay ingress was delivered after dispatch');
   if (record.signal?.aborted) {record.status = 'cancelled'; throw new Error('Relay was cancelled');}
   for (const ref of crossing) {
    if (record.received.has(ref.linkIndex)) throw new Error('Duplicate relay ingress');
    record.target.deliverLinkRef(ref);
    record.received.add(ref.linkIndex);
   }
   if (record.received.size !== record.ingress.size) return;
   try {
    await record.accept?.(record);
    if (record.signal?.aborted) throw new Error('Relay was cancelled');
    record.accepted = true;
    record.status = 'running';
    record.observe({kind: 'relay-accepted', relay: record.id, correlation: record.correlation, attempt: record.attempt});
    // Await only this source continuation. Other sessions have independent scheduler calls.
    await core.Scheduler.RunStaticAsync(record.target, t, {nodes: record.scope});
    if (record.returned.size !== record.returns.size) throw new Error('Relay completed without all declared results');
    record.status = 'completed';
    record.observe({kind: 'relay-resumed', relay: record.id, correlation: record.correlation, attempt: record.attempt});
   } catch (error) {
    record.status = record.signal?.aborted ? 'cancelled' : 'failed';
    record.observe({kind: 'relay-failed', relay: record.id, correlation: record.correlation, attempt: record.attempt, accepted: record.accepted, message: error.message});
    throw error;
   }
  }
 };
}
