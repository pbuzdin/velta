export const STOCK=Object.freeze({DeviceMessagesHint:70,WelcomeMessage:71,UpdateReminderMsgBody:86,DonationRequest:193}),DEVICE_CHAT_HINT="This chat holds messages from Velta itself, like tips and updates. Only you see it, and it stays on this device.",VELTA_WELCOME=`\u{1F44B} Welcome to Velta!

Velta is a private messenger built on the chatmail network, so you can chat with anyone on Delta Chat too. A few things you'll only find in Velta:

\u2022 Velta Circle: group audio calls for up to 6 people
\u2022 Velta Beam: send files straight to people in the chat
\u2022 Video calls that switch between audio and video anytime
\u2022 Reply threads that show every reply to a message in one place
\u2022 Your relay, your choice: pick which relay sends your messages, and see live whether each relay is sending fine or can't be reached
\u2022 Chat categories: filter your chat list with quick chips, like Unread
\u2022 Velta in your browser at https://velta.cc/web

Tips, news and downloads are at https://velta.cc.
The Velta team`,UPDATE_REMINDER=`\u26A0\uFE0F Your Velta version might be outdated.

Your chat partners may use newer apps, so some things can work less well, and you are missing the latest features.
Get the newest Velta at https://velta.cc or from your app store.`,ENJOYING_VELTA=`\u2764\uFE0F Glad you're enjoying Velta!

If Velta works well for you, tell a friend about it. Tips, news and downloads are at https://velta.cc.`,STOCK_OVERRIDES=Object.freeze({[STOCK.DeviceMessagesHint]:DEVICE_CHAT_HINT,[STOCK.WelcomeMessage]:VELTA_WELCOME,[STOCK.UpdateReminderMsgBody]:UPDATE_REMINDER,[STOCK.DonationRequest]:ENJOYING_VELTA}),SUPPRESSED_DEVICE_LABELS=Object.freeze(["core-welcome-image"]);
