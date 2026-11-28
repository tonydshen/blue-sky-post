-- bluesky_schema.sql - Blue Sky Post customer database
-- Created: 11/28/2026
--
-- Run as a MySQL admin (the database and the app user need privileges an
-- ordinary account doesn't have):
--     sudo mysql < sql/bluesky_schema.sql
-- Safe to run again: nothing that already exists is dropped or changed.
--
-- "blue-sky" would need backticks in every query, so the database is named
-- bluesky (lowercase, no hyphen).

CREATE DATABASE IF NOT EXISTS bluesky
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_0900_ai_ci;

USE bluesky;

-- One row per registered user of an app. A person registers once per app:
-- (email, app_code) is unique. Blue Sky Post's app code is 1001.
-- The _ci collation makes email lookups case-insensitive.
CREATE TABLE IF NOT EXISTS customers (
  id           INT UNSIGNED      NOT NULL AUTO_INCREMENT,
  first_name   VARCHAR(50)       NOT NULL,
  last_name    VARCHAR(50)       NOT NULL,
  email        VARCHAR(255)      NOT NULL,
  phone        VARCHAR(30)       NOT NULL DEFAULT '',
  address1     VARCHAR(100)      NOT NULL DEFAULT '',
  address2     VARCHAR(100)      NOT NULL DEFAULT '',
  city         VARCHAR(60)       NOT NULL DEFAULT '',
  state        VARCHAR(60)       NOT NULL DEFAULT '',
  country      VARCHAR(60)       NOT NULL DEFAULT '',
  zip_code     VARCHAR(20)       NOT NULL DEFAULT '',
  app_code     SMALLINT UNSIGNED NOT NULL DEFAULT 1001,
  date_created DATETIME          NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_customers_email_app (email, app_code)
) ENGINE=InnoDB;

-- Account used by test3.php (looks users up) and bsp-register.php (adds
-- them). Replace CHANGE_ME with a strong password, and put the same password
-- in $DOCUMENT_ROOT/includes/bluesky_db.php (see includes/bluesky_db.php.example).
-- If MySQL's password policy is on, it needs upper and lower case, a digit
-- and a symbol.
CREATE USER IF NOT EXISTS 'bluesky_app'@'localhost' IDENTIFIED BY 'CHANGE_ME';
GRANT SELECT, INSERT ON bluesky.customers TO 'bluesky_app'@'localhost';
