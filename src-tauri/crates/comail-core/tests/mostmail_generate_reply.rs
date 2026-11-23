use comail_core::{Core, config::Paths};

/// Manual paid-provider smoke. Only fabricated messages in a temporary database.
#[tokio::test]
#[ignore = "requires an explicitly configured direct DeepSeek key in the OS credential store"]
async fn generates_a_reply_to_the_selected_question_using_later_context() {
    let directory = tempfile::tempdir().unwrap();
    let core = Core::start(Paths::for_tests(directory.path()))
        .await
        .unwrap();
    let mut settings = core.get_settings().await.unwrap();
    settings.ai_base_url = "https://api.deepseek.com/v1".into();
    settings.ai_model = "deepseek-flash".into();
    settings.ai_model_instant.clear();
    settings.ai_model_cheap.clear();
    settings.ai_model_intelligent.clear();
    settings.language = "ru".into();
    core.set_settings(settings).await.unwrap();
    core.db.write(|conn| {
        conn.execute_batch("INSERT INTO accounts
            (id,email,provider,auth_kind,username,imap_host,imap_port,smtp_host,smtp_port,created_at)
            VALUES (701,'owner@example.test','imap','password','demo','127.0.0.1',1,'127.0.0.1',1,0);
            INSERT INTO folders(id, account_id, imap_name, role) VALUES(701,701,'Inbox','inbox');
            INSERT INTO threads(id, account_id, subject_norm, last_message_at, message_count) VALUES(701,701,'Пробные чертежи',3000,3);
            INSERT INTO messages(id,account_id,thread_id,folder_id,date,subject,from_addr,snippet,is_read) VALUES
            (701,701,701,701,1000,'Пробные чертежи','a@example.test','Какой номер чертежа у синей стойки?',1),
            (702,701,701,701,2000,'Пробные чертежи','b@example.test','Утвердили для синей стойки чертёж KM-4731, для красной чертёж KM-0950.',1),
            (703,701,701,701,3000,'Пробные чертежи','c@example.test','Когда доставка крепежа?',1);")?;
        Ok(())
    }).await.unwrap();
    let text = core
        .ai_draft(
            Some(701),
            Some(701),
            "Кратко ответь на выбранное письмо, используя факты переписки.".into(),
            String::new(),
            "Алексей".into(),
            Some(false),
            false,
            None,
        )
        .await
        .unwrap();
    assert!(
        text.contains("4731"),
        "The selected question was not answered using the fixture fact"
    );
    let sends = core
        .db
        .read(|conn| {
            Ok(conn.query_row(
                "SELECT COUNT(*) FROM pending_actions WHERE kind='send'",
                [],
                |r| r.get::<_, i64>(0),
            )?)
        })
        .await
        .unwrap();
    assert_eq!(sends, 0);
}
