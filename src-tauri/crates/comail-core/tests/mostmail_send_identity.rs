use comail_core::mime::{OutgoingMessage, build_message_with_id, parse_message};
use comail_core::models::{Address, EXCHANGE_IMAP_PORT, EXCHANGE_SMTP_PORT};

#[tokio::test]
async fn exchange_drafts_work_before_discovery_and_stay_account_scoped() {
    use comail_core::{Core, config::Paths, models::SaveDraftArgs};
    let directory = tempfile::tempdir().unwrap();
    let core = Core::start(Paths::for_tests(directory.path()))
        .await
        .unwrap();
    core.db.write(|conn| {
        conn.execute("INSERT INTO accounts
            (id,email,provider,auth_kind,username,imap_host,imap_port,smtp_host,smtp_port,created_at)
            VALUES (1,'first@example.com','imap','password','mostmail-11111111111111111111111111111111','127.0.0.1',?1,'127.0.0.1',?2,0),
                   (2,'second@example.com','imap','password','mostmail-22222222222222222222222222222222','127.0.0.1',?1,'127.0.0.1',?2,0)",
                   [EXCHANGE_IMAP_PORT, EXCHANGE_SMTP_PORT])?;
        for id in [1, 2] {
            assert!(comail_core::db::repo::accounts::get_config(conn, id)?.unwrap().is_most_bridge());
        }
        Ok(())
    }).await.unwrap();
    for account_id in [1, 2, 1] {
        let id = core
            .save_draft(SaveDraftArgs {
                draft_id: None,
                account_id,
                to: vec![Address {
                    name: None,
                    email: "recipient@example.com".into(),
                }],
                cc: vec![],
                bcc: vec![],
                subject: "Offline draft".into(),
                body_text: "Never sent".into(),
                body_html: None,
                mode: "new".into(),
                in_reply_to_message_id: None,
                attachments: vec![],
            })
            .await
            .unwrap();
        assert_eq!(core.get_draft(id).await.unwrap().account_id, account_id);
        let mut edited = core.get_draft(id).await.unwrap();
        edited.account_id = 3 - account_id;
        edited.draft_id = Some(id);
        assert_eq!(core.save_draft(edited).await.unwrap(), id);
        assert_eq!(core.get_draft(id).await.unwrap().account_id, 3 - account_id);
    }
    core.db
        .read(|conn| {
            let folders: i64 = conn.query_row(
                "SELECT COUNT(*) FROM folders WHERE role='drafts'",
                [],
                |r| r.get(0),
            )?;
            let mismatches: i64 = conn.query_row(
                "SELECT COUNT(*) FROM messages m JOIN folders f ON f.id=m.folder_id
                 JOIN threads t ON m.thread_id=t.id JOIN accounts a ON m.account_id=a.id
                 WHERE m.account_id<>f.account_id OR f.role<>'drafts'
                    OR m.account_id<>t.account_id OR m.from_addr<>a.email",
                [],
                |r| r.get(0),
            )?;
            assert_eq!(folders, 2);
            assert_eq!(mismatches, 0);
            Ok(())
        })
        .await
        .unwrap();
}

#[test]
fn queue_retry_keeps_message_identity_for_exchange_sent_deduplication() {
    let out = OutgoingMessage {
        from: Address {
            name: None,
            email: "sender@example.com".into(),
        },
        to: &[],
        cc: &[],
        bcc: &[],
        subject: "synthetic test",
        body_text: "no delivery",
        body_html: None,
        in_reply_to: None,
        references: &[],
        message_id_domain: "example.com",
        attachments: vec![],
    };
    let id = "<mostmail.11111111111111111111111111111111@example.com>";
    let (first_id, first) = build_message_with_id(&out, Some(id)).unwrap();
    let (retry_id, retry) = build_message_with_id(&out, Some(id)).unwrap();
    assert_eq!(first_id, retry_id);
    assert_eq!(
        parse_message(&first).unwrap().headers.message_id,
        parse_message(&retry).unwrap().headers.message_id
    );
    let (next_id, _) = build_message_with_id(
        &out,
        Some("<mostmail.22222222222222222222222222222222@example.com>"),
    )
    .unwrap();
    assert_ne!(first_id, next_id);
}
