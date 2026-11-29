import React from 'react';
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
import { ImportError } from '../../utils/csvImport';

export interface ImportResultDialogProps {
  open: boolean;
  /** Plural noun for what was being imported, e.g. "items". */
  noun: string;
  errors: ImportError[];
  onClose: () => void;
}

/**
 * The per-row report for a rejected import.
 *
 * A snackbar can hold "12 errors" and nothing more, which is the whole problem
 * with how imports used to report failure. This lists the row, the column and
 * what is wrong with it, so the file can be corrected.
 */
export const ImportResultDialog: React.FC<ImportResultDialogProps> = ({
  open,
  noun,
  errors,
  onClose
}) => {
  const rowCount = new Set(errors.map((error) => error.row)).size;

  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>Import rejected</DialogTitle>
      <DialogContent>
        <Alert severity="error" sx={{ mb: 2 }}>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            No {noun} were imported.
          </Typography>
          <Typography variant="body2">
            The file is checked in full before anything is saved, so your existing{' '}
            {noun} are unchanged. Fix the {errors.length === 1 ? 'problem' : 'problems'} below
            and import the file again.
          </Typography>
        </Alert>

        <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
          {errors.length} {errors.length === 1 ? 'problem' : 'problems'}
          {rowCount > 0 && ` across ${rowCount} ${rowCount === 1 ? 'row' : 'rows'}`}
        </Typography>

        <TableContainer sx={{ maxHeight: 420 }}>
          <Table size="small" stickyHeader>
            <TableHead>
              <TableRow>
                <TableCell sx={{ fontWeight: 'bold', width: 90 }}>Row</TableCell>
                <TableCell sx={{ fontWeight: 'bold', width: 200 }}>Column</TableCell>
                <TableCell sx={{ fontWeight: 'bold' }}>Problem</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {errors.map((error, index) => (
                <TableRow key={`${error.row}-${error.field}-${index}`} hover>
                  <TableCell>
                    {/* Row 0 means the problem is with the file, not a row. */}
                    {error.row > 0 ? error.row : '—'}
                  </TableCell>
                  <TableCell>{error.field || '—'}</TableCell>
                  <TableCell>{error.message}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} variant="contained" autoFocus>
          Close
        </Button>
      </DialogActions>
    </Dialog>
  );
};

export default ImportResultDialog;
