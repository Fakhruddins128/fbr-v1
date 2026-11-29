import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography
} from '@mui/material';
import { API_BASE_URL } from '../../services/api';

/**
 * Duplicates that were already on file before duplicate blocking existed.
 *
 * Blocking new duplicates says nothing about the rows that were there first,
 * and those are the ones that matter: two items sharing an HS code and
 * description split the derived stock figure between them. This finds them so
 * they can be dealt with from the page rather than from SQL.
 *
 * It only reports. Merging two records is a judgement about which one is real,
 * and about what to do with anything already pointing at the other, so it is
 * left to the user — who can select the surplus rows and delete them, which the
 * in-use check will refuse if anything depends on them.
 */

export type DuplicateTarget = 'items' | 'customers' | 'vendors';

interface DuplicateRow {
  id: string;
  label: string;
  createdAt: string;
}

interface DuplicateGroup {
  key: string;
  rows: DuplicateRow[];
}

export interface DuplicatesBannerProps {
  target: DuplicateTarget;
  /** Plural noun for the records, e.g. "items". */
  noun: string;
  /** What makes two of them the same, in words. */
  keyDescription: string;
  /** Bumped by the page after a change, to re-check. */
  refreshToken?: number;
}

export const DuplicatesBanner: React.FC<DuplicatesBannerProps> = ({
  target,
  noun,
  keyDescription,
  refreshToken = 0
}) => {
  const [groups, setGroups] = useState<DuplicateGroup[]>([]);
  const [open, setOpen] = useState(false);

  const check = useCallback(async () => {
    try {
      const token = localStorage.getItem('auth_token');
      const companyId = localStorage.getItem('selectedCompanyId');
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (companyId) headers['X-Company-ID'] = companyId;

      const response = await fetch(`${API_BASE_URL}/api/duplicates/${target}`, { headers });
      if (!response.ok) {
        // A failed check is not worth interrupting the page for; the banner
        // simply does not appear.
        setGroups([]);
        return;
      }

      const body = await response.json();
      setGroups(Array.isArray(body.groups) ? body.groups : []);
    } catch {
      setGroups([]);
    }
  }, [target]);

  useEffect(() => {
    check();
  }, [check, refreshToken]);

  if (groups.length === 0) {
    return null;
  }

  const total = groups.reduce((sum, group) => sum + group.rows.length, 0);
  const surplus = total - groups.length;

  return (
    <>
      <Alert
        severity="warning"
        sx={{ mb: 2 }}
        action={
          <Button color="inherit" size="small" onClick={() => setOpen(true)}>
            Review
          </Button>
        }
      >
        {groups.length} duplicated {groups.length === 1 ? 'value' : 'values'} already on
        file, across {total} {noun}. New duplicates are blocked, but these were here
        first.
      </Alert>

      <Dialog open={open} onClose={() => setOpen(false)} maxWidth="md" fullWidth>
        <DialogTitle>Duplicate {noun}</DialogTitle>
        <DialogContent>
          <Alert severity="info" sx={{ mb: 2 }}>
            <Typography variant="body2">
              Two {noun} count as the same record when they share the same{' '}
              {keyDescription}. Nothing is merged automatically — which one is the real
              record, and what to do with anything already pointing at the other, is
              yours to decide.
            </Typography>
            <Typography variant="body2" sx={{ mt: 1 }}>
              To clean up: tick the surplus rows in the table behind this dialog and use
              Delete selected. Anything still in use will be refused and will say what is
              using it.
            </Typography>
          </Alert>

          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            {surplus} surplus {surplus === 1 ? 'row' : 'rows'} across {groups.length}{' '}
            {groups.length === 1 ? 'group' : 'groups'}
          </Typography>

          <TableContainer sx={{ maxHeight: 420 }}>
            <Table size="small" stickyHeader>
              <TableHead>
                <TableRow>
                  <TableCell sx={{ fontWeight: 'bold' }}>Record</TableCell>
                  <TableCell sx={{ fontWeight: 'bold', width: 160 }}>Created</TableCell>
                  <TableCell sx={{ fontWeight: 'bold', width: 110 }}>Which</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {groups.map((group) =>
                  group.rows.map((row, index) => (
                    <TableRow key={row.id} hover>
                      <TableCell
                        sx={index === 0 ? { fontWeight: 600 } : { pl: 3, color: 'text.secondary' }}
                      >
                        {row.label}
                      </TableCell>
                      <TableCell>
                        {row.createdAt ? new Date(row.createdAt).toLocaleDateString() : '—'}
                      </TableCell>
                      <TableCell>
                        {/* Rows come back oldest first, so the first is the original. */}
                        {index === 0 ? 'Oldest' : `Copy ${index}`}
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </TableContainer>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setOpen(false)} variant="contained" autoFocus>
            Close
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
};

export default DuplicatesBanner;
