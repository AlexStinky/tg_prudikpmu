const Stripe = require('stripe');
const { userDBService } = require('./db');

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY) : null;
const ONE_TIME_PRICE_ID = 'price_1UoUh6I6NTcwZaBt0vIPtQyS';
const RECURRING_PRICE_ID = 'price_1UWGobI6NTcwZaBtna532tRR';
const RECURRING_SOURCE = 'telegram_opt_in';
const RECURRING_BILLING_START = 'immediate';
const ENDED_STATUSES = new Set(['canceled', 'incomplete_expired']);

function invoiceSubscriptionId(invoice) {
    return invoice.subscription ?? invoice.parent?.subscription_details?.subscription;
}

async function retrieveExisting(request) {
    try {
        return await request();
    } catch (error) {
        // Test objects are invisible to Live keys and vice versa.
        if (error.code === 'resource_missing') return null;
        throw error;
    }
}

class StripeService {
    /**
     * Создание Checkout-сессии с выбранным способом оплаты.
     */
    async createCheckoutSession(user, mode = 'payment') {
        if (!stripe) {
            throw new Error('STRIPE_SECRET_KEY is not configured in .env');
        }

        const priceId = mode === 'subscription' ? RECURRING_PRICE_ID : ONE_TIME_PRICE_ID;

        const successUrl = process.env.STRIPE_SUCCESS_URL || 'https://t.me';
        const cancelUrl = process.env.STRIPE_CANCEL_URL || 'https://t.me';

        const sessionPayload = {
            line_items: [
                {
                    price: priceId,
                    quantity: 1,
                },
            ],
            mode,
            success_url: `${successUrl}?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: cancelUrl,
            client_reference_id: String(user.chat_id),
            metadata: {
                chat_id: String(user.chat_id),
                username: user.username || ''
            }
        };

        if (mode === 'subscription') {
            sessionPayload.metadata.source = RECURRING_SOURCE;
            sessionPayload.metadata.billing_start = RECURRING_BILLING_START;
            sessionPayload.subscription_data = { metadata: sessionPayload.metadata };
            if (user.stripeCustomerId) sessionPayload.customer = user.stripeCustomerId;
        }

        try {
            return await stripe.checkout.sessions.create(sessionPayload);
        } catch (error) {
            if (!sessionPayload.customer || error.code !== 'resource_missing' || error.param !== 'customer') throw error;
            delete sessionPayload.customer;
            return stripe.checkout.sessions.create(sessionPayload);
        }
    }

    async getRenewalLink(user, includeEnded = false) {
        if (!user.stripeSubscriptionId && !user.stripeRecurringCheckoutId) return null;
        if (!stripe) throw new Error('Stripe is not configured');

        const session = await this.getSavedCheckout(user.stripeRecurringCheckoutId);
        return this.getSubscriptionLink(session?.subscription || user.stripeSubscriptionId, includeEnded);
    }

    async getSubscriptionLink(subscriptionId, includeEnded = false) {
        const subscription = await this.getSubscription(subscriptionId);
        if (!subscription || (!includeEnded && ENDED_STATUSES.has(subscription.status))) return null;

        const invoice = subscription.latest_invoice;
        if (invoice?.status === 'open' && invoice.hosted_invoice_url) {
            return { url: invoice.hosted_invoice_url, invoice: true };
        }
        return { url: await this.createPortalSession(subscription.customer, process.env.STRIPE_SUCCESS_URL) };
    }

    async getSavedCheckout(sessionId) {
        if (!sessionId) return null;
        return retrieveExisting(() => stripe.checkout.sessions.retrieve(sessionId));
    }

    async getSubscription(subscriptionId) {
        if (!subscriptionId) return null;
        return retrieveExisting(() => stripe.subscriptions.retrieve(subscriptionId, { expand: ['latest_invoice'] }));
    }

    async startRecurringCheckout(user) {
        if (!stripe) throw new Error('Stripe is not configured');
        const pending = await this.getSavedCheckout(user.stripeRecurringCheckoutId);
        const existing = await this.getSubscriptionLink(pending?.subscription || user.stripeSubscriptionId);
        if (existing) return { billing: existing };
        if (pending?.status === 'open') {
            if (pending.metadata?.billing_start === RECURRING_BILLING_START) return { url: pending.url };

            // Older links can still offer a trial. Expire them before showing a replacement.
            try {
                await stripe.checkout.sessions.expire(pending.id);
            } catch (error) {
                const latest = await this.getSavedCheckout(pending.id);
                if (latest?.status === 'complete') {
                    const billing = await this.getSubscriptionLink(latest.subscription);
                    if (billing) return { billing };
                    throw error;
                }
                if (latest && latest.status !== 'expired') throw error;
            }
        }

        const session = await this.createCheckoutSession(user, 'subscription');
        const saved = await userDBService.update({
            _id: user._id,
            stripeRecurringCheckoutId: user.stripeRecurringCheckoutId ?? null,
            stripeSubscriptionId: user.stripeSubscriptionId ?? null
        }, { stripeRecurringCheckoutId: session.id }, 'after');
        if (saved) return { url: session.url };

        // A concurrent request won. Only the saved Checkout URL is shown to the user.
        await stripe.checkout.sessions.expire(session.id);
        const current = await userDBService.get({ _id: user._id });
        if (!current) throw new Error('Telegram user not found');
        return this.startRecurringCheckout(current);
    }

    /**
     * Создание клиентского портала Stripe для управления подпиской/отмены
     */
    async createPortalSession(customerId, returnUrl) {
        if (!stripe) throw new Error('Stripe is not configured');
        const portalSession = await stripe.billingPortal.sessions.create({
            customer: customerId,
            return_url: returnUrl || 'https://t.me',
        });
        return portalSession.url;
    }
}

const stripeService = new StripeService();

module.exports = {
    stripeService,
    stripe,
    RECURRING_SOURCE,
    invoiceSubscriptionId
};

