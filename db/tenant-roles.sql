-- Existing admin accounts were created with the designation "Attendance"; show the new role name.
UPDATE users SET designation = 'Admin' WHERE role = 'admin' AND designation = 'Attendance';
