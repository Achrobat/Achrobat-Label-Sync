# Label Sync

Label Sync keeps GitHub labels consistent across an organization. One source repository holds the label set, which is exported into config files, validated, and synced to every selected repository.

It can also enforce pull request label rules across the organization, including required, failing, approval-protected, and sticky labels, through one reusable required check. Labels can also trigger review requests.

<!-- label-table:start -->
## Labels

| Label | Interactions |
| --- | --- |
| :construction: Testing on Zeta |  |
| :heavy_check_mark: Tested in full GTNH instance |  |
| :heavy_check_mark: Tested on Server |  |
| ⚠️ AUTHOR MERGE ONLY | Fails Label Test |
| ❌ There is a Merge Conflict With Another PR | Fails Label Test |
| Affects Balance | Required<br>Needs approval from [UltraProdigy](https://github.com/UltraProdigy)<br>Sticky, only [UltraProdigy](https://github.com/UltraProdigy) or [Admin team](https://github.com/orgs/Achrobat/teams/Admin) can remove it<br>Requests review from [admin team](https://github.com/orgs/Achrobat/teams/admin) once someone else approves |
| AI |  |
| Asset Change | Added when a PR changes `**/assets/**/*.{png,jpg,jpeg,gif,mcmeta,ogg,wav,mp3,psd,xcf,pdn,obj,mtl,blend,tcn}` (deletions don't count)<br>Needs approval from [Admin team](https://github.com/orgs/Achrobat/teams/Admin)<br>Sticky, only [Admin team](https://github.com/orgs/Achrobat/teams/Admin) can remove it |
| Bug Fix | Required<br>Requests review from [UltraProdigy](https://github.com/UltraProdigy) after approval from [NotUltraProdigy](https://github.com/NotUltraProdigy) |
| Chore | Required |
| Enhancement | Required |
| Frozen PR | Fails Label Test |
| New Feature | Required |
| Not Ready for Testing | Fails Label Test |
| Ongoing Freeze - Do NOT Merge | Fails Label Test |
| Performance | Required |
| Refactor | Required |
| Requires Admin | Needs approval from [Admin team](https://github.com/orgs/Achrobat/teams/Admin)<br>Requests review from [admin team](https://github.com/orgs/Achrobat/teams/admin) |
| Safe for Stable | Required |
| Waiting on PR | Fails Label Test |
| Zen *(not in labels.jsonc)* | Required in `Achrobat/PTR-76` |

Every PR needs at least one **Required** label to pass Label Test.

<sub>Generated from `config/` by 07 - Update-README-Labels. Edit the config, not this table.</sub>
<!-- label-table:end -->

## Documentation

- [Setup](docs/setup.md): get Label Sync running in your organization
- [Authentication](docs/authentication.md): set up a Personal Access Token or GitHub App
- [Configuration](docs/configuration.md): config files, safe defaults, and validation
- [Workflows](docs/workflows.md): sync, remove, inventory, transfer, and reset labels
- [Label Test](docs/label-test.md): pull request label rules, review requests, and distributing the check to repositories

## License

This project is licensed under the [MIT License](LICENSE).
