# VibeMusic — Telegram Mini App

Веб-приложение (Telegram Mini App) + Telegram-бот + серверный стриминг SoundCloud/Audius, поиск текстов (LRCLIB), видеообложки (Apple Motion), свайп-навигация и 2 темы (**Чёрно-фиолетовая** и **Чёрно-синяя**).

## Деплой 24/7 на бесплатный хостинг (Render.com — ПК не нужен)
1. Загрузи содержимое папки `D:\VibeMusicMiniApp` в **приватный** или обычный репозиторий GitHub (**не загружай файл `.env`** — он уже добавлен в `.gitignore`).
2. Зайди на [Render.com](https://render.com) → **New + → Web Service** → выбери свой репозиторий (`render.yaml` подхватится автоматически).
3. В разделе **Environment Variables** добавь:
   - `BOT_TOKEN` = токен твоего бота от `@BotFather`.
4. Нажми **Deploy**. После запуска Render выдаст постоянный `https://....onrender.com` адрес.
5. Сервер сам:
   - поставит синюю кнопку меню **«Открыть VibeMusic»** в твоём боте (`setChatMenuButton`);
   - будет отвечать на `/start` кнопкой запуска Mini App;
   - будет проверять Telegram-подпись `initData` и сразу показывать имя, `@username` и аватарку пользователя, сохраняя его избранное, плейлисты и тему.

## Локальный запуск для проверки
```bash
npm install
npm start
```
Открой `http://localhost:3000`.
