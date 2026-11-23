# Вход через Google и Microsoft

OAuth позволяет входить в свой ящик в браузере, пользуясь регистрацией приложения у провайдера. Для обычного Gmail, если аккаунт разрешает пароль приложения, достаточно выбрать **Gmail** в форме подключения и ввести [пароль приложения](https://support.google.com/accounts/answer/185833). Для Outlook.com и Microsoft 365 используется OAuth.

## Gmail

1. Создайте проект в [Google Cloud](https://console.cloud.google.com/). В Google Auth Platform настройте сведения о приложении и аудиторию. Для проекта в Testing добавьте свой Gmail в список тестовых пользователей.
2. Добавьте область доступа `https://mail.google.com/` для IMAP и SMTP. Для адресной книги дополнительно включите [People API](https://console.cloud.google.com/apis/library/people.googleapis.com) в том же проекте.
3. В разделе Clients создайте клиент типа **Desktop app** и скачайте его JSON.
4. В MostMail выберите **Войти через Google** и укажите скачанный файл. Подтвердите почтовый доступ в браузере. Если нужно, отдельно нажмите **Синхронизировать контакты** в настройках аккаунта и выдайте разрешение на чтение Google Contacts.

В Testing токен обновления OAuth для доступа к почте обычно истекает через семь дней. При отключении доступа MostMail предложит повторить вход. Скачанный JSON храните у себя и не прикладывайте к задачам на GitHub. [Документация Google](https://developers.google.com/identity/protocols/oauth2/native-app) · [Срок действия токенов](https://developers.google.com/identity/protocols/oauth2#expiration).

## Outlook.com и Microsoft 365

1. В [Microsoft Entra](https://entra.microsoft.com/) откройте **App registrations → New registration**.
2. Выберите поддержку аккаунтов в любом каталоге и личных Microsoft account. В качестве платформы Redirect URI укажите **Public client / native (mobile & desktop)** с адресом `http://localhost`.
3. Добавьте разрешения **Office 365 Exchange Online → Delegated** на `IMAP.AccessAsUser.All` и `SMTP.Send`, если их требует политика организации. Рабочий аккаунт может потребовать согласия администратора.
4. Скопируйте **Application (client) ID** в **Настройки → Аккаунты → Приложения OAuth**. Нажмите **Войти через Microsoft** и завершите вход в браузере.

Для приложения этого типа нужен только идентификатор клиента. В организации должны быть доступны IMAP и SMTP AUTH для конкретного ящика. [Документация Microsoft](https://learn.microsoft.com/en-us/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth).
