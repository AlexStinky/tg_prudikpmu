const fs = require('fs');
const moment = require('moment');
const TelegrafI18n = require('telegraf-i18n/lib/i18n');

const i18n = new TelegrafI18n({
    directory: './locales',
    defaultLanguage: 'ru',
    sessionName: 'session',
    useSession: true,
    templateData: {
        pluralize: TelegrafI18n.pluralize,
        uppercase: (value) => value.toUpperCase()
    }
});

const text = (lang, key, data) => i18n.t(lang, key, data);

const formatDate = (date) => {
    if (!date) return '-';
    return moment(date).format('DD.MM.YYYY HH:mm');
};

const formatExpiresAt = (date, lang = 'ru') => {
    if (!date) {
        try {
            return i18n.t(lang, 'subscription_forever') || 'Навсегда ∞';
        } catch (e) {
            return 'Навсегда ∞';
        }
    }
    return moment(date).format('DD.MM.YYYY HH:mm');
};

const start = (lang, user, message_id = null) => {
    const isSubscribed = user && user.subscriptionStatus === 'active';
    const isForever = isSubscribed && !user.subscriptionExpiresAt;

    let inline_keyboard = [];

    if (isSubscribed) {
        inline_keyboard.push([{
            text: i18n.t(lang, 'status_button'),
            callback_data: 'sub_status'
        }]);
        if (!isForever) {
            inline_keyboard.push([{
                text: i18n.t(lang, 'renew_button'),
                callback_data: 'sub_pay'
            }]);
        }
    } else {
        inline_keyboard.push([{
            text: i18n.t(lang, 'subscribe_button'),
            callback_data: 'sub_pay'
        }]);
        inline_keyboard.push([{
            text: i18n.t(lang, 'status_button'),
            callback_data: 'sub_status'
        }]);
    }

    inline_keyboard.push([{
        text: i18n.t(lang, 'language_button'),
        callback_data: 'choose_lang'
    }]);

    return {
        type: message_id ? 'edit_text' : 'text',
        message_id,
        text: i18n.t(lang, 'start_message'),
        extra: {
            reply_markup: {
                inline_keyboard
            }
        }
    };
};

const subscriptionStatus = (lang, user, message_id = null) => {
    const isSubscribed = user && user.subscriptionStatus === 'active';
    const isForever = isSubscribed && !user.subscriptionExpiresAt;
    let textContent = '';

    if (isSubscribed) {
        textContent = i18n.t(lang, 'subscription_status_active', {
            expiresAt: formatExpiresAt(user.subscriptionExpiresAt, lang)
        });
    } else {
        textContent = i18n.t(lang, 'subscription_status_none');
    }

    const inline_keyboard = [];

    if (!isForever) {
        inline_keyboard.push([{
            text: isSubscribed ? i18n.t(lang, 'renew_button') : i18n.t(lang, 'subscribe_button'),
            callback_data: 'sub_pay'
        }]);
    }

    inline_keyboard.push([{
        text: i18n.t(lang, 'back_button'),
        callback_data: 'cancel'
    }]);

    return {
        type: message_id ? 'edit_text' : 'text',
        message_id,
        text: textContent,
        extra: {
            reply_markup: {
                inline_keyboard
            }
        }
    };
};

const checkoutLink = (lang, checkoutUrl, message_id = null) => {
    return {
        type: message_id ? 'edit_text' : 'text',
        message_id,
        text: i18n.t(lang, 'subscription_checkout_message'),
        extra: {
            reply_markup: {
                inline_keyboard: [
                    [{
                        text: i18n.t(lang, 'subscription_checkout_button'),
                        url: checkoutUrl
                    }],
                    [{
                        text: i18n.t(lang, 'back_button'),
                        callback_data: 'cancel'
                    }]
                ]
            }
        }
    };
};

const subscriptionActivated = (lang, expiresAt, inviteLink) => {
    return {
        type: 'text',
        text: i18n.t(lang, 'subscription_activated_title', {
            expiresAt: formatExpiresAt(expiresAt, lang),
            inviteLink: inviteLink ? `<a href="${inviteLink}">${inviteLink}</a>` : '<i>(Перевірте налаштування каналу)</i>'
        }),
        extra: {
            reply_markup: {
                inline_keyboard: inviteLink ? [
                    [{
                        text: '➡️ Перейти в канал',
                        url: inviteLink
                    }]
                ] : []
            }
        }
    };
};

const subscriptionGranted = (lang, expiresAt, inviteLink) => {
    return {
        type: 'text',
        text: i18n.t(lang, 'subscription_granted_title', {
            expiresAt: formatExpiresAt(expiresAt, lang),
            inviteLink: inviteLink ? `<a href="${inviteLink}">${inviteLink}</a>` : '<i>(Перевірте налаштування каналу)</i>'
        }),
        extra: {
            reply_markup: {
                inline_keyboard: inviteLink ? [
                    [{
                        text: '➡️ Перейти в канал',
                        url: inviteLink
                    }]
                ] : []
            }
        }
    };
};

const subscriptionExpiringReminder = (lang, days, expiresAt) => {
    return {
        type: 'text',
        text: i18n.t(lang, 'subscription_reminder_title', {
            days,
            expiresAt: formatDate(expiresAt)
        }),
        extra: {
            reply_markup: {
                inline_keyboard: [
                    [{
                        text: i18n.t(lang, 'renew_button'),
                        callback_data: 'sub_pay'
                    }]
                ]
            }
        }
    };
};

const subscriptionExpired = (lang) => {
    return {
        type: 'text',
        text: i18n.t(lang, 'subscription_expired_title'),
        extra: {
            reply_markup: {
                inline_keyboard: [
                    [{
                        text: i18n.t(lang, 'subscribe_button'),
                        callback_data: 'sub_pay'
                    }]
                ]
            }
        }
    };
};

const chooseLanguage = (lang, message_id = null) => {
    return {
        type: message_id ? 'edit_text' : 'text',
        message_id,
        text: i18n.t(lang, 'choose_language_title'),
        extra: {
            reply_markup: {
                inline_keyboard: [
                    [{
                        text: '🇷🇺 Русский' + (lang === 'ru' ? ' ✅' : ''),
                        callback_data: 'set_lang_ru'
                    }],
                    [{
                        text: '🇬🇧 English' + (lang === 'en' ? ' ✅' : ''),
                        callback_data: 'set_lang_en'
                    }],
                    [{
                        text: '🇵🇱 Polski' + (lang === 'pl' ? ' ✅' : ''),
                        callback_data: 'set_lang_pl'
                    }],
                    [{
                        text: i18n.t(lang, 'back_button'),
                        callback_data: 'cancel'
                    }]
                ]
            }
        }
    };
};

module.exports = {
    text,
    formatDate,
    formatExpiresAt,
    start,
    subscriptionStatus,
    checkoutLink,
    chooseLanguage,
    subscriptionActivated,
    subscriptionGranted,
    subscriptionExpiringReminder,
    subscriptionExpired
};
