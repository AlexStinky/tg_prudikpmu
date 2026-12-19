const { stripe } = require('../services/stripe');
const { listRepeatPayments, planStopRenewals, stopRenewals } = require('../services/stripeLegacy');

const CONFIRMATION_TTL_MS = 10 * 60 * 1000;

function subscriberLabel(subscription) {
    const { chat_id, username } = subscription.metadata;
    const handle = /^[a-z\d_]{1,32}$/i.test(username || '') ? `@${username} · ` : '';
    return `${handle}Telegram ID ${chat_id} · ${subscription.id}`;
}

function sendList(ctx, title, rows, filename) {
    const text = rows.length ? `${title}\n\n${rows.join('\n')}` : title;
    if (text.length <= 3900) return ctx.reply(text);

    return ctx.replyWithDocument({ source: Buffer.from(text, 'utf8'), filename }, { caption: title });
}

async function handleStripeAdminCommand(ctx, command, args) {
    const priceId = process.env.STRIPE_LEGACY_PRICE_ID;
    if (!stripe || !priceId) {
        await ctx.reply('Укажите прежнюю рекуррентную цену в STRIPE_LEGACY_PRICE_ID и ключ Stripe в STRIPE_SECRET_KEY.');
        return;
    }

    try {
        const price = await stripe.prices.retrieve(priceId);
        if (price.type !== 'recurring') {
            await ctx.reply('STRIPE_LEGACY_PRICE_ID должен указывать на прежнюю рекуррентную цену Stripe.');
            return;
        }
        const mode = price.livemode ? 'Live' : 'Test';

        if (command === '/stripe_renewals') {
            await ctx.reply(`Собираю повторные платежи в Stripe ${mode}…`);
            const report = await listRepeatPayments(price.id);
            const rows = report.map(({ subscription, payments, secondInvoice }) => {
                const date = new Date(secondInvoice.paidAt * 1000).toISOString().slice(0, 10);
                return `${subscriberLabel(subscription)} · оплат ${payments} · вторая ${date} UTC · ${secondInvoice.id}`;
            });
            await sendList(ctx, `Stripe ${mode}. Подписок с двумя и более списаниями: ${rows.length}.`, rows, 'stripe-renewals.txt');
            return;
        }

        if (args.length === 0) {
            delete ctx.session.stripeRenewalPreview;
            const candidates = await planStopRenewals(price.id);
            if (candidates.length === 0) {
                await ctx.reply(`Stripe ${mode}. Подписок с включённым автопродлением по этой цене нет.`);
                return;
            }

            ctx.session.stripeRenewalPreview = {
                priceId: price.id,
                subscriptionIds: candidates.map(({ id }) => id),
                expiresAt: Date.now() + CONFIRMATION_TTL_MS
            };
            const title = `Stripe ${mode}. Подписок к отмене в конце периода: ${candidates.length}.\n` +
                'Для подтверждения в течение 10 минут отправьте /stripe_stop_renewals confirm';
            await sendList(ctx, title, candidates.map(subscriberLabel), 'stripe-cancellations.txt');
            return;
        }

        if (args.length !== 1 || args[0] !== 'confirm') {
            await ctx.reply('Для предварительного списка отправьте /stripe_stop_renewals');
            return;
        }

        const preview = ctx.session.stripeRenewalPreview;
        if (!preview || preview.priceId !== price.id || preview.expiresAt <= Date.now()) {
            await ctx.reply('Сначала получите свежий список командой /stripe_stop_renewals');
            return;
        }

        delete ctx.session.stripeRenewalPreview;
        await ctx.reply(`Отключаю автопродление в Stripe ${mode} к концу текущего периода…`);
        const result = await stopRenewals(price.id, preview.subscriptionIds);
        const title = `Stripe ${mode}. Отмена запланирована: ${result.scheduled}. ` +
            `Пропущено после перепроверки: ${result.skipped}. Ошибок: ${result.failed.length}.`;
        await sendList(ctx, title, result.failed, 'stripe-cancellation-errors.txt');
    } catch (error) {
        console.error('[Stripe admin]', command, error.type || error.name, error.code || '');
        await ctx.reply('Не удалось завершить запрос к Stripe. Проверьте цену и права ключа, затем повторите команду.');
    }
}

module.exports = { handleStripeAdminCommand };
