// A pretend PayPal for the ads' own PayPal app (decision 225). It never reaches PayPal.
// Subscriptions answer a repeated PayPal-Request-Id with the same subscription, as PayPal does
// for 72 hours, unless `forgetsRequestIds` is set; verification succeeds only for the webhook id
// a notice was sent to, so a notice for the fee-credit app fails here. Live calls get live plan
// ids and live approval links, so the two PayPal environments never share an id.

export const ADS_ENV = Object.freeze({
  ADS_PAYPAL_CLIENT_ID: 'ads-sandbox-client',
  ADS_PAYPAL_CLIENT_SECRET: 'ads-sandbox-secret',
  ADS_PAYPAL_WEBHOOK_ID: 'ADS-WEBHOOK-1',
  ADS_PAYPAL_ENV: 'sandbox',
})

export const AD_WEBHOOK_HEADERS = Object.freeze({
  'content-type': 'application/json',
  'paypal-auth-algo': 'SHA256withRSA',
  'paypal-cert-url': 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42',
  'paypal-transmission-id': '69cd13f0-d67a-11e5-baa3-778b53f4ae55',
  'paypal-transmission-sig': 'valid-signature',
  'paypal-transmission-time': '2026-12-17T20:00:00Z',
})

export type PayPalCall = Readonly<{ method: string; url: string; headers: Readonly<Record<string, string>>; body: string }>

export type FakeAdPayPal = {
  fetcher: typeof fetch
  calls: PayPalCall[]
  /** The webhook id the pretend PayPal signs notices for. */
  signedFor: string
  forgetsRequestIds: boolean
  /** The next subscription create is made at PayPal, but its answer is lost on the way back. */
  loseNextCreateAnswer: boolean
  /** The next subscription create is refused with a 422. */
  refuseNextCreate: boolean
  /** The next subscription create answers this status and makes nothing, then this resets to null. */
  nextCreateStatus: number | null
  /** Each subscription create's answer names this plan instead of the one asked for. */
  createAnswerPlanId: string | null
  /** A plan read back answers this price (for example '31.00') instead of its own. */
  planReadPrice: Record<string, string>
  /** What the list endpoint answers. */
  listed: Record<string, unknown>[]
  verificationDown: boolean
  cancelFails: boolean
  /** Each subscription create answers this long after PayPal made it, so two at once overlap. */
  createDelayMs: number
  /** Every subscription the pretend PayPal made, in order, whether or not its answer arrived. */
  made: Record<string, unknown>[]
  // Decision 226: what Check PayPal and a take-down read.
  /** A subscription's status as PayPal reads it back; ACTIVE when not set. A cancel makes it CANCELLED. */
  subscriptionStatus: Record<string, string>
  /** The payments PayPal lists for a subscription, as PayPal's transaction objects. */
  transactions: Record<string, Record<string, unknown>[]>
  /** Disputes by id, as PayPal's dispute objects. */
  disputes: Record<string, Record<string, unknown>>
  /** Every call fails as if PayPal could not be reached, sign-in included. */
  unreachable: boolean
}

export function fakeAdPayPal(): FakeAdPayPal {
  const bySubscriptionRequest = new Map<string, Record<string, unknown>>()
  const state: FakeAdPayPal = {
    calls: [],
    signedFor: ADS_ENV.ADS_PAYPAL_WEBHOOK_ID,
    forgetsRequestIds: false,
    loseNextCreateAnswer: false,
    refuseNextCreate: false,
    nextCreateStatus: null,
    createAnswerPlanId: null,
    planReadPrice: {},
    listed: [],
    verificationDown: false,
    cancelFails: false,
    createDelayMs: 0,
    made: [],
    subscriptionStatus: {},
    transactions: {},
    disputes: {},
    unreachable: false,
    fetcher: (async () => { throw new Error('replaced below') }) as typeof fetch,
  }
  state.fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const live = url.hostname === 'api-m.paypal.com'
    const method = init?.method ?? 'GET'
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    const body = typeof init?.body === 'string' ? init.body : ''
    state.calls.push(Object.freeze({ method, url: url.href, headers, body }))
    if (state.unreachable) throw new TypeError('PayPal could not be reached')
    if (url.pathname === '/v1/oauth2/token') {
      return Response.json({ access_token: 'pretend-token', token_type: 'Bearer', expires_in: 3600 })
    }
    if (url.pathname === '/v1/notifications/verify-webhook-signature') {
      if (state.verificationDown) return Response.json({ name: 'SERVICE_UNAVAILABLE' }, { status: 503 })
      const fields = JSON.parse(body) as { webhook_id?: string }
      return Response.json({ verification_status: fields.webhook_id === state.signedFor ? 'SUCCESS' : 'FAILURE' })
    }
    if (url.pathname === '/v1/catalogs/products') return Response.json({ id: 'PROD-AD-1' }, { status: 201 })
    if (url.pathname === '/v1/billing/plans' && method === 'POST') {
      const plan = JSON.parse(body) as { billing_cycles: Array<{ pricing_scheme: { fixed_price: { value: string } } }> }
      const value = plan.billing_cycles[0]!.pricing_scheme.fixed_price.value
      return Response.json({ id: `P-${live ? 'LIVE' : ''}AD${value.replace('.', '')}`, status: 'ACTIVE' }, { status: 201 })
    }
    const planMatch = /^\/v1\/billing\/plans\/(P-(?:LIVE)?AD(\d+))$/u.exec(url.pathname)
    if (planMatch && method === 'GET') {
      const value = state.planReadPrice[planMatch[1]!] ?? `${Number(planMatch[2]) / 100}.00`
      return Response.json({
        id: planMatch[1], status: 'ACTIVE',
        billing_cycles: [{
          frequency: { interval_unit: 'MONTH', interval_count: 1 }, tenure_type: 'REGULAR', sequence: 1, total_cycles: 0,
          pricing_scheme: { fixed_price: { currency_code: 'USD', value } },
        }],
        payment_preferences: { auto_bill_outstanding: false, payment_failure_threshold: 1 },
      })
    }
    if (url.pathname === '/v1/billing/subscriptions' && method === 'POST') {
      const requestId = headers['paypal-request-id'] ?? ''
      if (state.refuseNextCreate) {
        state.refuseNextCreate = false
        return Response.json({ name: 'UNPROCESSABLE_ENTITY' }, { status: 422 })
      }
      if (state.nextCreateStatus !== null) {
        const status = state.nextCreateStatus
        state.nextCreateStatus = null
        return Response.json({ name: 'REFUSED' }, { status })
      }
      const parsed = JSON.parse(body) as { plan_id: string; custom_id: string }
      let subscription = state.forgetsRequestIds ? undefined : bySubscriptionRequest.get(requestId)
      if (!subscription) {
        const id = `I-AD${String(state.made.length + 1).padStart(10, '0')}`
        subscription = {
          id, status: 'APPROVAL_PENDING', plan_id: parsed.plan_id, custom_id: parsed.custom_id,
          links: [{ rel: 'approve', method: 'GET', href: `https://www.${live ? '' : 'sandbox.'}paypal.com/webapps/billing/subscriptions?ba_token=BA-${id}` }],
        }
        bySubscriptionRequest.set(requestId, subscription)
        state.made.push(subscription)
      }
      if (state.createDelayMs > 0) await new Promise(resolve => setTimeout(resolve, state.createDelayMs))
      if (state.loseNextCreateAnswer) {
        state.loseNextCreateAnswer = false
        throw new TypeError('the answer was lost on the way back')
      }
      return Response.json(state.createAnswerPlanId === null ? subscription : { ...subscription, plan_id: state.createAnswerPlanId }, { status: 201 })
    }
    if (url.pathname === '/v1/billing/subscriptions' && method === 'GET') {
      return Response.json({ subscriptions: state.listed })
    }
    const cancelMatch = /^\/v1\/billing\/subscriptions\/([^/]+)\/cancel$/u.exec(url.pathname)
    if (cancelMatch) {
      if (state.cancelFails) return Response.json({ name: 'UNPROCESSABLE_ENTITY' }, { status: 422 })
      const status = state.subscriptionStatus[decodeURIComponent(cancelMatch[1]!)] ?? 'ACTIVE'
      if (status !== 'ACTIVE' && status !== 'SUSPENDED') return Response.json({ name: 'SUBSCRIPTION_STATUS_INVALID' }, { status: 422 })
      state.subscriptionStatus[decodeURIComponent(cancelMatch[1]!)] = 'CANCELLED'
      return new Response(null, { status: 204 })
    }
    const transactionsMatch = /^\/v1\/billing\/subscriptions\/([^/]+)\/transactions$/u.exec(url.pathname)
    if (transactionsMatch && method === 'GET') {
      const listed = state.transactions[decodeURIComponent(transactionsMatch[1]!)] ?? []
      return Response.json({ transactions: listed, total_items: listed.length, total_pages: 1 })
    }
    const subscriptionMatch = /^\/v1\/billing\/subscriptions\/([^/]+)$/u.exec(url.pathname)
    if (subscriptionMatch && method === 'GET') {
      const id = decodeURIComponent(subscriptionMatch[1]!)
      const made = state.made.find(item => item.id === id)
      return Response.json({
        id, status: state.subscriptionStatus[id] ?? 'ACTIVE', plan_id: made?.plan_id ?? 'P-AD3000',
        status_update_time: '2026-12-17T20:00:00Z',
      })
    }
    if (url.pathname === '/v1/customer/disputes' && method === 'GET') {
      const sale = url.searchParams.get('disputed_transaction_id')
      const items = Object.values(state.disputes).filter(dispute => (dispute.disputed_transactions as Array<{ seller_transaction_id: string }>)
        .some(item => item.seller_transaction_id === sale)).map(dispute => ({ dispute_id: dispute.dispute_id, status: dispute.status }))
      return Response.json({ items, links: [] })
    }
    const disputeMatch = /^\/v1\/customer\/disputes\/([^/]+)$/u.exec(url.pathname)
    if (disputeMatch && method === 'GET') {
      const dispute = state.disputes[decodeURIComponent(disputeMatch[1]!)]
      return dispute ? Response.json(dispute) : Response.json({ name: 'RESOURCE_NOT_FOUND' }, { status: 404 })
    }
    throw new Error(`the pretend PayPal has no ${method} ${url.pathname}`)
  }) as typeof fetch
  return state
}

export function saleNotice(input: Readonly<{
  eventId: string
  saleId: string
  subscriptionId: string
  total: string
  at: Date
  currency?: string
  custom?: string
}>): string {
  return JSON.stringify({
    id: input.eventId,
    event_type: 'PAYMENT.SALE.COMPLETED',
    resource_type: 'sale',
    resource: {
      id: input.saleId,
      state: 'completed',
      amount: { total: input.total, currency: input.currency ?? 'USD' },
      billing_agreement_id: input.subscriptionId,
      create_time: input.at.toISOString(),
      ...(input.custom === undefined ? {} : { custom: input.custom }),
    },
  })
}

export function refundNotice(input: Readonly<{
  eventId: string; saleId: string; total: string; at: Date; reversal?: boolean; refundId?: string; state?: string
}>): string {
  return JSON.stringify({
    id: input.eventId,
    event_type: input.reversal ? 'PAYMENT.SALE.REVERSED' : 'PAYMENT.SALE.REFUNDED',
    resource_type: 'refund',
    resource: {
      id: input.refundId ?? `R-${input.eventId}`, sale_id: input.saleId, state: input.state ?? 'completed',
      amount: { total: input.total, currency: 'USD' }, create_time: input.at.toISOString(),
    },
  })
}

export function subscriptionNotice(input: Readonly<{ eventId: string; subscriptionId: string; eventType: string; status: string; at: Date; planId?: string }>): string {
  return JSON.stringify({
    id: input.eventId,
    event_type: input.eventType,
    create_time: input.at.toISOString(),
    resource_type: 'subscription',
    resource: { id: input.subscriptionId, status: input.status, plan_id: input.planId ?? 'P-AD3000', status_update_time: input.at.toISOString() },
  })
}

export function postNotice(body: string, headers: Readonly<Record<string, string>> = AD_WEBHOOK_HEADERS): RequestInit {
  return { method: 'POST', headers: { ...headers, 'content-length': String(Buffer.byteLength(body, 'utf8')) }, body }
}

/** A PayPal dispute object, as PayPal sends it in a notice and answers it when read. */
export function disputeResource(input: Readonly<{
  disputeId: string; saleId: string; status: string; at: Date; outcome?: string
}>): Record<string, unknown> {
  return {
    dispute_id: input.disputeId,
    create_time: input.at.toISOString(),
    update_time: input.at.toISOString(),
    disputed_transactions: [{ seller_transaction_id: input.saleId }],
    reason: 'MERCHANDISE_OR_SERVICE_NOT_RECEIVED',
    status: input.status,
    dispute_amount: { currency_code: 'USD', value: '30.00' },
    ...(input.outcome === undefined ? {} : { dispute_outcome: { outcome_code: input.outcome } }),
  }
}

export function disputeNotice(input: Readonly<{
  eventId: string; disputeId: string; saleId: string; status: string; at: Date; outcome?: string; eventType?: string
}>): string {
  return JSON.stringify({
    id: input.eventId,
    event_type: input.eventType ?? (input.status === 'RESOLVED' ? 'CUSTOMER.DISPUTE.RESOLVED' : 'CUSTOMER.DISPUTE.CREATED'),
    resource_type: 'dispute',
    resource: disputeResource(input),
  })
}

export function paymentFailedNotice(input: Readonly<{ eventId: string; subscriptionId: string; at: Date }>): string {
  return JSON.stringify({
    id: input.eventId,
    event_type: 'BILLING.SUBSCRIPTION.PAYMENT.FAILED',
    create_time: input.at.toISOString(),
    resource_type: 'subscription',
    resource: { id: input.subscriptionId, status: 'ACTIVE' },
  })
}

/** One payment as PayPal lists it for a subscription. */
export function listedPayment(input: Readonly<{ saleId: string; total: string; at: Date; status?: string }>): Record<string, unknown> {
  return {
    id: input.saleId,
    status: input.status ?? 'COMPLETED',
    amount_with_breakdown: { gross_amount: { currency_code: 'USD', value: input.total } },
    time: input.at.toISOString(),
  }
}
