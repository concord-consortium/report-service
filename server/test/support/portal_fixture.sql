DROP TABLE IF EXISTS users;
-- MySQL 8's default collation, which CI's server uses, unlike a connection's utf8mb4_general_ci
CREATE TABLE users (id INT PRIMARY KEY, login VARCHAR(255), first_name VARCHAR(255), last_name VARCHAR(255), email VARCHAR(255), primary_account_id INT) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
DROP TABLE IF EXISTS portal_districts;
CREATE TABLE portal_districts (id INT PRIMARY KEY, name VARCHAR(255), state VARCHAR(2));
DROP TABLE IF EXISTS portal_schools;
CREATE TABLE portal_schools (id INT PRIMARY KEY, name VARCHAR(255), district_id INT, state VARCHAR(80), country_id INT);
DROP TABLE IF EXISTS portal_school_memberships;
CREATE TABLE portal_school_memberships (id INT PRIMARY KEY, member_id INT, member_type VARCHAR(255), school_id INT, INDEX member_type_id_index (member_type, member_id));
DROP TABLE IF EXISTS portal_teachers;
CREATE TABLE portal_teachers (id INT PRIMARY KEY, user_id INT);
DROP TABLE IF EXISTS portal_teacher_clazzes;
CREATE TABLE portal_teacher_clazzes (id INT PRIMARY KEY, clazz_id INT, teacher_id INT);
DROP TABLE IF EXISTS portal_student_clazzes;
CREATE TABLE portal_student_clazzes (id INT PRIMARY KEY, clazz_id INT, student_id INT);
DROP TABLE IF EXISTS portal_offerings;
CREATE TABLE portal_offerings (id INT PRIMARY KEY, runnable_type VARCHAR(255), runnable_id INT, clazz_id INT);
DROP TABLE IF EXISTS external_activities;
CREATE TABLE external_activities (id INT PRIMARY KEY, name VARCHAR(255), url TEXT);
DROP TABLE IF EXISTS portal_learners;
CREATE TABLE portal_learners (id INT PRIMARY KEY, student_id INT, offering_id INT, secure_key VARCHAR(255), created_at DATETIME NOT NULL);
DROP TABLE IF EXISTS portal_runs;
CREATE TABLE portal_runs (id INT PRIMARY KEY, learner_id INT);
DROP TABLE IF EXISTS portal_student_permission_forms;
CREATE TABLE portal_student_permission_forms (id INT PRIMARY KEY, portal_student_id INT, portal_permission_form_id INT);
DROP TABLE IF EXISTS admin_cohorts;
CREATE TABLE admin_cohorts (id INT PRIMARY KEY, name VARCHAR(255), project_id INT);
DROP TABLE IF EXISTS admin_cohort_items;
CREATE TABLE admin_cohort_items (id INT PRIMARY KEY, admin_cohort_id INT, item_type VARCHAR(255), item_id INT);
DROP TABLE IF EXISTS admin_projects;
CREATE TABLE admin_projects (id INT PRIMARY KEY, name VARCHAR(255));
DROP TABLE IF EXISTS portal_clazzes;
CREATE TABLE portal_clazzes (id INT PRIMARY KEY, name VARCHAR(255), class_word VARCHAR(255), class_hash VARCHAR(48) NULL);
DROP TABLE IF EXISTS portal_students;
CREATE TABLE portal_students (id INT PRIMARY KEY, user_id INT, is_teacher_preview_student TINYINT(1) NOT NULL DEFAULT 0);
DROP TABLE IF EXISTS portal_permission_forms;
CREATE TABLE portal_permission_forms (id INT PRIMARY KEY, name VARCHAR(255), project_id INT);
DROP TABLE IF EXISTS portal_countries;
CREATE TABLE portal_countries (id INT PRIMARY KEY, name VARCHAR(255));
DROP TABLE IF EXISTS admin_tags;
CREATE TABLE admin_tags (id INT PRIMARY KEY, tag VARCHAR(255), scope VARCHAR(255));
DROP TABLE IF EXISTS taggings;
CREATE TABLE taggings (id INT PRIMARY KEY, tag_id INT, context VARCHAR(255), taggable_type VARCHAR(255), taggable_id INT);
DROP TABLE IF EXISTS admin_project_materials;
CREATE TABLE admin_project_materials (id INT PRIMARY KEY, project_id INT, material_type VARCHAR(255), material_id INT);
DROP TABLE IF EXISTS roles;
CREATE TABLE roles (id INT PRIMARY KEY, title VARCHAR(255));
DROP TABLE IF EXISTS roles_users;
CREATE TABLE roles_users (role_id INT, user_id INT);
DROP TABLE IF EXISTS admin_project_users;
CREATE TABLE admin_project_users (id INT PRIMARY KEY, project_id INT, user_id INT, is_admin TINYINT(1), is_researcher TINYINT(1), expiration_date DATE NULL);
DROP TABLE IF EXISTS report_learners;
CREATE TABLE report_learners (
  id INT PRIMARY KEY AUTO_INCREMENT,
  learner_id INT, student_id INT, user_id INT, offering_id INT, class_id INT, runnable_id INT NULL,
  last_run DATETIME NULL,
  teachers_name VARCHAR(255), student_name VARCHAR(255), username VARCHAR(255),
  school_name VARCHAR(255), class_name VARCHAR(255), school_id INT,
  permission_forms MEDIUMTEXT,
  teachers_district VARCHAR(255), teachers_state VARCHAR(255), teachers_email VARCHAR(255),
  permission_forms_id VARCHAR(255), teachers_id VARCHAR(255),
  INDEX index_report_learners_on_learner_id (learner_id)
);
INSERT INTO users VALUES
  (101,'stu.one','Stu','One','stu.one@e.org',NULL),
  (102,'stu.two','Stu','Two','stu.two@e.org',NULL),
  (103,'stu.three','Stu','Three','stu.three@e.org',NULL),
  (104,'stu.four','Stu','Four','stu.four@e.org',NULL),
  (131,'ann','Ann','Teach','ann@e.org',NULL),
  (135,'eve','Eve','Internal','eve@concord.org',NULL),
  (132,'bob','Bob','Teach','bob@e.org',NULL),
  (133,'cid','Cid','Teach','cid@e.org',NULL),
  (105,'stu.five','Stu','Five','stu.five@e.org',NULL);
-- Dist Y's comma is deliberate: the report joins district names on commas and must scrub them
INSERT INTO portal_districts VALUES (41,'Dist W','NH'), (42,'Dist Y, Region 2','MA');
-- get_internal_teacher_ids/1 matches schools named like '%concord consortium%', so school 53 is
-- what makes the exclude_internal flag observable.
-- School 54 belongs to no project and has no state, so it is both the entity a scoped caller
-- must not see and the row that makes '(Unknown)' a real state option.
INSERT INTO portal_schools VALUES (51,'School W',41,'NH',1), (52,'School Y',42,'MA',1),
  (53,'Concord Consortium',41,'NH',1), (54,'School No State',41,NULL,1);
INSERT INTO portal_school_memberships VALUES
  (1,31,'Portal::Teacher',51), (2,31,'Portal::Teacher',52), (3,32,'Portal::Teacher',52),
  (4,35,'Portal::Teacher',53);
INSERT INTO portal_teachers VALUES (31,131),(32,132),(33,133),(35,135);
INSERT INTO portal_teacher_clazzes VALUES (1,601,31),(2,601,32),(3,602,31),(4,602,33),(5,602,34);
INSERT INTO portal_student_clazzes VALUES (1,601,71),(2,601,72),(3,602,73),(4,602,74);
INSERT INTO portal_offerings VALUES (701,'ExternalActivity',801,601),(702,'ExternalActivity',802,601),(703,'ExternalActivity',801,602);
-- Activity 803 reaches project 900 through its materials and through no cohort, which is the
-- shape the assignment scope's disjunction admits and a conjunction would drop.
INSERT INTO external_activities VALUES
  (801,'Activity One','https://activity.example.org/a?answersSourceKey=src.example.org'),
  (802,'Activity Two',NULL),
  (803,'Activity Three',NULL);
INSERT INTO portal_learners VALUES
  (901,71,701,'SECUREKEY123','2026-04-01 09:00:00'),
  (902,72,702,NULL,'2026-04-02 09:00:00'),
  (903,73,703,'SECUREKEY903','2026-04-03 09:00:00'),
  (904,74,703,'SECUREKEY904','2026-04-04 09:00:00');
INSERT INTO portal_runs VALUES (1,901),(2,901);
INSERT INTO portal_student_permission_forms VALUES (1,71,11),(2,71,12),(3,71,13);
INSERT INTO admin_cohorts VALUES (1,'Cohort One',900),(2,'Cohort Two',901);
INSERT INTO admin_cohort_items VALUES (1,1,'Portal::Teacher',31),(2,1,'ExternalActivity',801),(3,1,'Portal::Teacher',35);
INSERT INTO admin_projects VALUES (900,'Proj A'),(901,'Proj B');
INSERT INTO portal_countries VALUES (1,'United States'),(2,'Canada');
-- Form 13's name sorts before the others while its project sorts after, so ordering by the form
-- name and ordering by the displayed "project: form" label give different answers.
-- Form 14 has no signed students, so no teacher and no project reach it.
INSERT INTO portal_permission_forms VALUES (11,'Form 1',900),(12,'Form 2',901),(13,'Aardvark Form',901),
  (14,'Unreachable Form',901);
-- Student 75 is in no class, so no teacher and no project reach them.
INSERT INTO portal_students (id, user_id) VALUES (71,101),(72,102),(73,103),(74,104),(75,105);
-- Student 73 is a teacher's learner mode account, so its learner (903) is a `teacher_learner`.
UPDATE portal_students SET is_teacher_preview_student = 1 WHERE id = 73;
INSERT INTO admin_tags VALUES (1,'Science','subject_areas'),(2,'Math','subject_areas'),(3,'Not A Subject','other');
INSERT INTO taggings VALUES (1,1,'subject_areas','ExternalActivity',801);
-- Three classes share a label so a page boundary can fall inside the tie, and their ids disagree
-- numerically and lexicographically. Two classes have no class word, so CONCAT yields a NULL label
-- for each. Two rather than one, so a page of size one ends on a NULL cursor with another NULL
-- still to visit, which is the only shape that catches an ordering that is not null safe.
-- Class 603 has no teacher, so no project reaches it.
INSERT INTO portal_clazzes (id, name, class_word) VALUES
  (2,'Adams','a'),(3,'No Word',NULL),(4,'No Word Two',NULL),(5,'Lincoln High','sec'),
  (9,'Lincoln High','sec'),(40,'Lincoln High','sec'),(77,'Zed','z'),
  (601,'Class 601','c'),(602,'Class 602','c'),(603,'Class 603','c');
-- Class hashes: 601 set, and 602 NULL and 603 empty, the two shapes ClassHashes.fetch leaves out.
UPDATE portal_clazzes SET class_hash = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' WHERE id = 601;
UPDATE portal_clazzes SET class_hash = '' WHERE id = 603;
INSERT INTO portal_teacher_clazzes VALUES
  (10,2,31),(11,3,31),(12,5,31),(13,9,31),(14,40,31),(15,77,31),(16,4,31);
INSERT INTO admin_project_materials VALUES (1,900,'ExternalActivity',801),(2,900,'ExternalActivity',803);
INSERT INTO admin_project_users VALUES (1,900,555,1,0,NULL),(2,900,557,0,1,NULL);
-- researchers 564, 565, 566 expire yesterday, today, tomorrow; relative dates keep each row meaning the same on every run
INSERT INTO admin_project_users VALUES
  (6,900,564,0,1,DATE_SUB(CURDATE(), INTERVAL 1 DAY)),
  (7,900,565,0,1,CURDATE()),
  (8,900,566,0,1,DATE_ADD(CURDATE(), INTERVAL 1 DAY));
INSERT INTO users VALUES (564,'res.expired','Res','Expired','res.expired@e.org',NULL),
  (565,'res.today','Res','Today','res.today@e.org',NULL),(566,'res.tomorrow','Res','Tomorrow','res.tomorrow@e.org',NULL);
-- the catalog's role reads: 560 is a site admin, 555 administers project 900, 557 researches it. 561 has a blank last name and email, so no report-server user can be stored for it
INSERT INTO users VALUES (555,'padmin','Pat','Admin','pat@e.org',NULL),(557,'rres','Rae','Search','rae@e.org',NULL),(560,'sadmin','Sam','Site','sam@e.org',NULL),(561,'blank','Blank','','',NULL);
INSERT INTO roles VALUES (1,'admin'),(2,'manager');
INSERT INTO roles_users VALUES (1,560),(2,555);
INSERT INTO report_learners
  (learner_id,student_id,user_id,offering_id,class_id,last_run,teachers_name,student_name,username,
   school_name,class_name,school_id,permission_forms,teachers_district,teachers_state,teachers_email,
   permission_forms_id,teachers_id)
VALUES
  (901,71,101,701,601,'2026-05-01 10:00:00','Ann Teach, Bob Teach','Stu One','stu.one',
   'School W','Class 601',51,'Proj A: Form 1,Proj B: Form 2','Dist W, Dist Y, Dist Y','NH, MA, MA',
   'ann@e.org, bob@e.org','11,12','31, 32'),
  (902,72,102,702,601,NULL,'Ann Teach, Bob Teach','Stu Two','stu.two',
   'School W','Class 601',51,NULL,NULL,NULL,'ann@e.org, bob@e.org','','31, 32'),
  (903,73,101,703,602,'2026-05-02 11:00:00','Ann Teach, Cid Teach, Gone Teach','Stu Three','stu.three',
   'School W','Class 602',51,NULL,'Dist W, Dist Y','NH, MA','ann@e.org, cid@e.org, gone@e.org','','31, 33, 34'),
  (904,74,102,703,602,NULL,NULL,'Stu Four','stu.four',
   'School W','Class 602',51,NULL,NULL,NULL,NULL,NULL,NULL);
-- Project 902 reaches class 604 through teacher 36; learner 905's stored lists put 901's form
-- first, so a researcher's kept form sits second.
INSERT INTO admin_projects VALUES (902,'Proj C');
INSERT INTO admin_cohorts VALUES (3,'Cohort Three',902);
INSERT INTO admin_cohort_items VALUES (4,3,'Portal::Teacher',36),(5,3,'ExternalActivity',801);
INSERT INTO users VALUES (136,'dee','Dee','Teach','dee@e.org',NULL),
  (106,'stu.six','Stu','Six','stu.six@e.org',NULL),(107,'stu.seven','Stu','Seven','stu.seven@e.org',NULL),
  (108,'stu.eight','Stu','Eight','stu.eight@e.org',NULL);
INSERT INTO portal_teachers VALUES (36,136);
INSERT INTO portal_clazzes (id, name, class_word) VALUES (604,'Class 604','d');
INSERT INTO portal_teacher_clazzes VALUES (17,604,36);
INSERT INTO portal_students (id, user_id) VALUES (76,106),(77,107),(78,108);
INSERT INTO portal_student_clazzes VALUES (5,604,76),(6,604,77),(7,604,78);
INSERT INTO portal_offerings VALUES (704,'ExternalActivity',801,604);
INSERT INTO portal_learners VALUES
  (905,76,704,'SECUREKEY905','2026-04-05 09:00:00'),
  (906,77,704,'SECUREKEY906','2026-04-06 09:00:00'),
  (907,78,704,'SECUREKEY907','2026-04-07 09:00:00');
INSERT INTO portal_permission_forms VALUES (15,'Form C',902);
INSERT INTO portal_student_permission_forms VALUES (4,76,15),(5,77,12),(14,76,12);
INSERT INTO report_learners
  (learner_id,student_id,user_id,offering_id,class_id,last_run,teachers_name,student_name,username,
   school_name,class_name,school_id,permission_forms,teachers_district,teachers_state,teachers_email,
   permission_forms_id,teachers_id)
VALUES
  (905,76,106,704,604,NULL,'Dee Teach','Stu Six','stu.six',NULL,'Class 604',NULL,'Proj B: Form 2,Proj C: Form C',NULL,NULL,'dee@e.org','12,15','36'),
  (906,77,107,704,604,NULL,'Dee Teach','Stu Seven','stu.seven',NULL,'Class 604',NULL,'Proj B: Form 2',NULL,NULL,'dee@e.org','12','36'),
  (907,78,108,704,604,NULL,'Dee Teach','Stu Eight','stu.eight',NULL,'Class 604',NULL,NULL,NULL,NULL,'dee@e.org',NULL,'36');
-- 562 administers 900 and researches 902; 563 researches 902; 567 holds both roles on 900; 568's
-- researcher row has a NULL is_admin; 570 is a site admin who also researches 900.
INSERT INTO admin_project_users VALUES (3,900,562,1,0,NULL),(4,902,562,0,1,NULL),(5,902,563,0,1,NULL),
  (9,900,567,1,1,NULL),(13,901,568,NULL,1,NULL),(16,900,570,0,1,NULL);
INSERT INTO roles_users VALUES (1,570);
-- 569 researches 900 and 902; student 78 is in 902's class 604 and holds only 900's form, so the
-- form must belong to the project that reaches the class, not to any of the caller's projects.
INSERT INTO admin_project_users VALUES (14,900,569,0,1,NULL),(15,902,569,0,1,NULL);
INSERT INTO portal_student_permission_forms VALUES (13,78,11);
-- student 76, reached only through 902, also holds 900's form, so a named admin-project form is
-- one of the caller's projects for a user with both roles
INSERT INTO portal_student_permission_forms VALUES (15,76,11);
-- 571 administers 903 and researches 902; student 79 is in 903's class 605 and 902's class 604 and
-- holds 902's form and 901's, so a foreign form's admin-class exception must be the matched class's
INSERT INTO admin_projects VALUES (903,'Proj D');
INSERT INTO admin_cohorts VALUES (4,'Cohort Four',903);
INSERT INTO admin_cohort_items VALUES (6,4,'Portal::Teacher',37);
INSERT INTO users VALUES (137,'fay','Fay','Teach','fay@e.org',NULL),(109,'stu.nine','Stu','Nine','stu.nine@e.org',NULL);
INSERT INTO portal_teachers VALUES (37,137);
INSERT INTO portal_clazzes (id, name, class_word) VALUES (605,'Class 605','e');
INSERT INTO portal_teacher_clazzes VALUES (18,605,37);
INSERT INTO portal_students (id, user_id) VALUES (79,109);
INSERT INTO portal_student_clazzes VALUES (8,605,79),(9,604,79);
INSERT INTO portal_student_permission_forms VALUES (16,79,15),(17,79,12);
INSERT INTO admin_project_users VALUES (17,903,571,1,0,NULL),(18,902,571,0,1,NULL);
-- 572 researches 903, which has no permission forms, so every student its cohort classes reach is
-- theirs: learner 908's student holds only other projects' forms, and learner 909's holds none.
INSERT INTO admin_cohort_items VALUES (7,4,'ExternalActivity',801);
INSERT INTO portal_offerings VALUES (705,'ExternalActivity',801,605);
INSERT INTO portal_learners VALUES (908,79,705,'SECUREKEY908','2026-04-08 09:00:00'),
  (909,80,705,'SECUREKEY909','2026-04-09 09:00:00');
INSERT INTO users VALUES (572,'res.noforms','Res','Noforms','res.noforms@e.org',NULL),
  (110,'stu.ten','Stu','Ten','stu.ten@e.org',NULL);
INSERT INTO portal_students (id, user_id) VALUES (80,110);
INSERT INTO portal_student_clazzes VALUES (10,605,80);
INSERT INTO admin_project_users VALUES (19,903,572,0,1,NULL);
INSERT INTO report_learners
  (learner_id,student_id,user_id,offering_id,class_id,last_run,teachers_name,student_name,username,
   school_name,class_name,school_id,permission_forms,teachers_district,teachers_state,teachers_email,
   permission_forms_id,teachers_id)
VALUES
  (908,79,109,705,605,NULL,'Fay Teach','Stu Nine','stu.nine',NULL,'Class 605',NULL,'Proj C: Form C,Proj B: Form 2',NULL,NULL,'fay@e.org','15,12','37'),
  (909,80,110,705,605,NULL,'Fay Teach','Stu Ten','stu.ten',NULL,'Class 605',NULL,NULL,NULL,NULL,'fay@e.org',NULL,'37');
-- 904 has no forms and no members; its cohort reaches 902's class 604, so a class reached through a
-- formless project the caller does not research stays out of their whole classes.
INSERT INTO admin_projects VALUES (904,'Proj E');
INSERT INTO admin_cohorts VALUES (5,'Cohort Five',904);
INSERT INTO admin_cohort_items VALUES (8,5,'Portal::Teacher',36);
-- Cohort 6 holds teacher 31 and no activity, so project 900's materials are its only route to an
-- activity: 801 and 803 are admitted, and 802, which no project holds, is not.
INSERT INTO admin_cohorts VALUES (6,'Cohort Six',900);
INSERT INTO admin_cohort_items VALUES (9,6,'Portal::Teacher',31);
-- Rows of other types whose ids are activities' ids: cohort 2 does not hold activity 803, and
-- project 901 does not hold activity 802.
INSERT INTO admin_cohort_items VALUES (10,2,'Investigation',803);
INSERT INTO admin_project_materials VALUES (3,901,'Investigation',802);
-- An offering of another type in teacher 31's class 601 whose runnable id is activity 803's.
INSERT INTO portal_offerings VALUES (707,'Investigation',803,601);

-- Class 606, for the reports that count students: teacher 38's class, where ordinary student 81 and
-- teacher learner 82 both ran activity 801. Those reports read run times and offering dates, which
-- no other fixture row needs. Teacher 38 has no school, so these rows add no country or subject-area
-- option. Detailed Metrics by School, Summary Metrics by Subject Area and Detailed Metrics by
-- Assignment have SQL tests only: the first two need grade, city and country-code tables and columns
-- this fixture lacks, and this MySQL's ONLY_FULL_GROUP_BY mode refuses the third.
ALTER TABLE portal_offerings ADD COLUMN created_at DATETIME NULL;
ALTER TABLE portal_runs ADD COLUMN start_time DATETIME NULL;
INSERT INTO users VALUES (138,'gil','Gil','Teach','gil@e.org',NULL),
  (111,'stu.eleven','Stu','Eleven','stu.eleven@e.org',NULL),(112,'gil.lm','Gil','Teach','gil.lm@e.org',NULL);
INSERT INTO portal_teachers VALUES (38,138);
INSERT INTO portal_clazzes (id, name, class_word) VALUES (606,'Class 606','f');
INSERT INTO portal_teacher_clazzes VALUES (19,606,38);
INSERT INTO portal_students (id, user_id, is_teacher_preview_student) VALUES (81,111,0),(82,112,1);
INSERT INTO portal_student_clazzes VALUES (11,606,81),(12,606,82);
INSERT INTO portal_offerings VALUES (706,'ExternalActivity',801,606,'2026-03-01 09:00:00');
INSERT INTO portal_learners VALUES (910,81,706,'SECUREKEY910','2026-04-10 09:00:00'),
  (911,82,706,'SECUREKEY911','2026-04-11 09:00:00');
INSERT INTO portal_runs VALUES (10,910,'2026-04-10 10:00:00'),(11,911,'2026-04-12 10:00:00'),
  (12,911,'2026-04-14 10:00:00');
