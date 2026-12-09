-- Fixture rows. Values containing MUST-NOT-LEAK, the private names, the
-- person's names and the learner's UUID must never reach either output file.
USE portal;
INSERT INTO admin_projects (id, name, public, created_at, updated_at) VALUES
  (1, 'Public Project', 1, '2025-01-01', '2025-01-01'),
  (2, 'Grant Secret Project MUST-NOT-LEAK', 0, '2025-01-01', '2025-01-01');
INSERT INTO admin_cohorts (id, project_id, name, email_notifications_enabled) VALUES
  (1, 1, 'Public Cohort', 0), (2, 2, 'Private Cohort MUST-NOT-LEAK', 0), (3, NULL, 'Orphan Cohort MUST-NOT-LEAK', 1);
INSERT INTO materials_collections (id, name, project_id, description, created_at, updated_at) VALUES
  (1, 'Public Collection', 1, 'description MUST-NOT-LEAK', '2025-01-01', '2025-01-01'),
  (2, 'Private Collection MUST-NOT-LEAK', 2, NULL, '2025-01-01', '2025-01-01');
INSERT INTO tools (id, name, source_type, tool_id, remote_duplicate_url) VALUES
  (1, 'ActivityPlayer', 'ActivityPlayer', 'https://activity-player.concord.org', NULL);
INSERT INTO external_activities (id, name, user_id, url, teacher_guide_url, author_email, publication_status, offerings_count,
  is_official, student_report_enabled, is_featured, has_pretest, allow_collaboration, is_locked, logging, is_assessment_item,
  is_archived, archive_date, license_code, append_auth_token, enable_sharing, material_type, saves_student_data, tool_id,
  has_teacher_edition, teacher_copyable, created_at, updated_at) VALUES
  (1, 'Wildfire Explorer', 10, 'https://activity-player.concord.org/?activity=https%3A%2F%2Fauthoring.concord.org%2Fapi%2Fv1%2Factivities%2F2.json',
   'https://example.org/guide', 'author MUST-NOT-LEAK@example.org', 'published', 3, 0, 1, 0, 0, 0, NULL, 1, 0, 0, NULL, 'CC-BY', 0, 1,
   'Activity', 1, 1, 0, NULL, '2025-01-01', '2025-01-01'),
  (2, 'Ms Lee private copy MUST-NOT-LEAK', 11, 'https://authoring.concord.org/sequences/45', '', NULL, 'private', 1, 0, 1, 0, 0, 0,
   NULL, 0, 0, 0, NULL, NULL, 0, 1, 'Sequence', 1, NULL, 0, NULL, '2025-02-01', '2025-02-01'),
  (3, 'Official Draft', 12, NULL, NULL, NULL, 'draft', 0, 1, 1, 0, 0, 0, NULL, 0, 0, 0, NULL, NULL, 0, 1, 'Activity', 1, NULL, 0, NULL,
   '2025-03-01', '2025-03-01'),
  (4, 'Staging Copy', 12, 'https://authoring.staging.concord.org/activities/2', NULL, NULL, 'published', 0, 0, 1, 0, 0, 0, NULL, 0, 0, 0,
   NULL, NULL, 0, 1, 'Activity', 1, NULL, 0, NULL, '2025-03-01', '2025-03-01');
INSERT INTO favorites (id, user_id, favoritable_id, favoritable_type, created_at, updated_at) VALUES
  (1, 10, 1, 'ExternalActivity', '2025-01-01', '2025-01-01'), (2, 10, 7, 'Other', '2025-01-01', '2025-01-01');
INSERT INTO portal_schools (id, name, district_id, state, zipcode, ncessch, country_id, description, created_at, updated_at) VALUES
  (1, 'Jane Smith MUST-NOT-LEAK Home School', NULL, 'MA', '01742', NULL, 1, 'description MUST-NOT-LEAK', '2025-01-01', '2025-01-01'),
  (2, 'Springfield High', 5, 'IL', '62701', '170000100001', 1, NULL, '2025-01-01', '2025-01-01'),
  (3, 'The Concord Consortium', NULL, 'MA', '01742', '', 1, NULL, '2025-01-01', '2025-01-01');
INSERT INTO portal_districts (id, name, state, leaid, zipcode, created_at, updated_at) VALUES
  (5, 'Springfield District', 'IL', '1700001', '62701', '2025-01-01', '2025-01-01');
INSERT INTO portal_countries (id, name, formal_name, capital, two_letter, three_letter, tld, iso_id, created_at, updated_at) VALUES
  (1, 'United States', 'United States of America', 'Washington', 'US', 'USA', '.us', 840, '2025-01-01', '2025-01-01');
INSERT INTO users (id, state, confirmed_at, sign_in_count, email_subscribed, primary_account_id, login, email, first_name, last_name,
  current_sign_in_at, last_sign_in_at, created_at, updated_at) VALUES
  (10, 'active', '2025-01-01', 4, 0, NULL, 'jsmith-MUST-NOT-LEAK', 'jsmith-MUST-NOT-LEAK@example.org', 'Jane', 'Smithson-MUST-NOT-LEAK',
   '2025-06-01', '2025-05-01', '2025-01-01', '2025-01-01'),
  (20, 'active', NULL, 9, 0, NULL, 'kid-MUST-NOT-LEAK', 'kid-MUST-NOT-LEAK@example.org', 'Kid', 'Learner-MUST-NOT-LEAK',
   NULL, NULL, '2025-01-01', '2025-01-01');
INSERT INTO portal_teachers (id, user_id, left_pane_submenu_item, teacher_preview_student_id, created_at, updated_at) VALUES
  (1, 10, NULL, 2, '2025-01-01', '2025-01-01');
INSERT INTO portal_students (id, user_id, grade_level_id, is_teacher_preview_student, created_at, updated_at) VALUES
  (1, 20, NULL, 0, '2025-01-01', '2025-01-01'), (2, 21, NULL, 1, '2025-01-01', '2025-01-01');
INSERT INTO portal_clazzes (id, course_id, teacher_id, logging, is_archived, created_at, updated_at) VALUES
  (1, NULL, 1, 1, 0, '2025-01-01', '2025-01-01');
INSERT INTO portal_offerings (id, clazz_id, runnable_id, runnable_type, active, default_offering, position, locked, created_at, updated_at) VALUES
  (1, 1, 1, 'ExternalActivity', 1, 0, 0, 0, '2025-01-01', '2025-01-01');
INSERT INTO portal_learners (id, student_id, offering_id, secure_key, uuid, created_at, updated_at) VALUES
  (1, 1, 1, '6f1c2d3e-4b5a-4c6d-8e9f-0a1b2c3d4e5f', '11111111-2222-4333-8444-555555555555', '2025-01-01', '2025-01-01'),
  (2, 2, 1, NULL, NULL, '2015-01-01', '2015-01-01');
INSERT INTO portal_runs (id, start_time, learner_id) VALUES (1, '2025-03-04 15:00:00', 1), (2, '2025-03-05 15:00:00', 1);
INSERT INTO portal_school_memberships (id, member_id, member_type, school_id, created_at, updated_at) VALUES
  (1, 1, 'Portal::Teacher', 2, '2025-01-01', '2025-01-01');
INSERT INTO roles (id, title, position) VALUES (2, 'admin', 1), (6, 'member', 4);
INSERT INTO roles_users (role_id, user_id) VALUES (2, 10), (6, 20);
INSERT INTO admin_project_users (id, project_id, user_id, expiration_date) VALUES (1, 1, 10, '2026-06-30');
INSERT INTO user_offering_metadata (id, user_id, offering_id, active, locked, created_at, updated_at) VALUES
  (1, 20, 1, 1, 0, '2025-01-01 10:00:00.123456', '2025-01-01 10:00:00.123456');
INSERT INTO projects (id, title) VALUES (1, 'Public LARA Project'), (2, 'Private LARA Project MUST-NOT-LEAK');
INSERT INTO lightweight_activities (id, project_id, name, notes, publication_status, is_official, defunct) VALUES
  (1, 2, 'Secret Draft About Bob MUST-NOT-LEAK', 'notes MUST-NOT-LEAK', 'private', 0, 0),
  (2, 1, 'Ocean Currents', NULL, 'public', 0, 0),
  (3, 1, 'Official Hidden Activity', NULL, 'hidden', 1, 0);
INSERT INTO sequences (id, project_id, title, publication_status, is_official, defunct) VALUES
  (45, 2, 'Private Sequence MUST-NOT-LEAK', 'private', 0, 0), (46, 1, 'Public Sequence', 'public', 0, 0);
INSERT INTO lightweight_activities_sequences (lightweight_activity_id, sequence_id, position) VALUES (2, 46, 1);
INSERT INTO interactive_pages (id, lightweight_activity_id, position, is_hidden, is_completion) VALUES (1, 2, 1, 0, 0), (2, 2, 2, 0, 1);
INSERT INTO sections (id, interactive_page_id, `show`, position) VALUES (1, 1, 1, 1);
INSERT INTO page_items (id, interactive_page_id, section_id, embeddable_type, embeddable_id, position) VALUES
  (1, 1, 1, 'ManagedInteractive', 1, 1), (2, 1, 1, 'MwInteractive', 1, 2);
INSERT INTO library_interactives (id, name, base_url) VALUES (1, 'CODAP', 'https://codap.concord.org/app/static/dg/en/cert/index.html');
INSERT INTO managed_interactives (id, library_interactive_id, name, is_hidden, url_fragment, authored_state) VALUES
  (1, 1, 'interactive name MUST-NOT-LEAK', 0, '?url=https://codap-resources.concord.org/doc.json',
   '{"prompt":"Write about your day PROSE-MUST-NOT-LEAK","url":"https:\\/\\/models-resources.concord.org\\/sage\\/index.html?x=1"}');
INSERT INTO mw_interactives (id, is_hidden, url, authored_state) VALUES
  (1, 0, 'https://lab.concord.org/embeddable.html#interactives/x.json', NULL);
